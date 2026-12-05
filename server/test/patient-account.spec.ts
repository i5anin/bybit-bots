import { describe, expect, it } from 'vitest';
import { PATIENT_PLAN, simulatePatientAccount } from '../src/backtest/patient-account.js';
import type { MarketHistory } from '../src/backtest/single-account.js';
const HOUR = 3_600_000, DAY = 24 * HOUR;

/** Создаёт прогрев и изменяемый рынок для проверки бюджета и причинности. */
function market(symbol = 'TESTUSDT'): MarketHistory {
  return { symbol, lot: { minOrderAmt: 5, minOrderQty: 0, qtyStep: 0.001 },
    candles: Array.from({ length: 40 * 24 }, (_, i) => {
      const price = 100 + i / 24;
      return { time: i * HOUR, open: price, high: price, low: price, close: price, volume: 1 };
    }) };
}

/** Изменяет весь будущий участок, сохраняя корректные OHLC. */
function priceAfter(m: MarketHistory, hour: number, price: number): void {
  for (const candle of m.candles.slice(hour)) Object.assign(candle, { open: price, high: price, low: price, close: price });
}

describe('patient account with finite averaging', () => {
  it('shares only 10000 rubles across assets and includes fees in net profit', () => {
    const r = simulatePatientAccount([market('A'), market('B'), market('C'), market('D')], 22 * DAY, 40 * DAY);
    const first = r.operations.filter(o => o.side === 'buy' && o.time === 22 * DAY);
    expect(first).toHaveLength(4);
    for (const operation of first) {
      const cost = operation.price * operation.quantity * (1 + PATIENT_PLAN.slippagePct / 100)
        * PATIENT_PLAN.rubPerUsdt + operation.feesRub;
      expect(cost).toBeLessThanOrEqual(625);
      expect(cost).toBeGreaterThan(610);
    }
    expect(r.closed).toBeGreaterThan(0);
    expect(r.operations.filter(o => o.side === 'sell').every(o => o.pnlRub! > 0)).toBe(true);
    expect(r.pnlRub).toBeCloseTo(r.realizedRub + r.unrealizedRub, 8);
    expect(r.feesRub).toBeCloseTo(r.operations.reduce((s, o) => s + o.feesRub, 0), 8);
  });

  it('limits purchases and reports an underwater position rather than erasing it', () => {
    const m = market();
    for (let day = 23; day <= 28; day++) priceAfter(m, day * 24, 122 * 0.8 ** (day - 22));
    const r = simulatePatientAccount([m], 22 * DAY, 40 * DAY);
    expect(r.operations.filter(o => o.side === 'buy')).toHaveLength(4);
    expect(r.closed).toBe(0);
    expect(r.endRub).toBeLessThan(10000);
    expect(r.openPositions[0]!.buys).toBe(4);
    expect(r.openPositions[0]!.waitingDays).toBe(18);
    expect(r.pnlRub).toBeCloseTo(r.unrealizedRub, 8);
    expect(r.cashRub).toBeGreaterThanOrEqual(0);
  });

  it('keeps all earlier operations and equity when future candles change', () => {
    const a = market(), b = market(); priceAfter(b, 30 * 24, 20);
    const first = simulatePatientAccount([a], 22 * DAY, 40 * DAY);
    const second = simulatePatientAccount([b], 22 * DAY, 40 * DAY);
    expect(first.operations.filter(o => o.time < 30 * DAY)).toEqual(second.operations.filter(o => o.time < 30 * DAY));
    expect(first.curve.filter(p => p.time <= 30 * DAY)).toEqual(second.curve.filter(p => p.time <= 30 * DAY));
  });

  it('does not sell at a loss after a price gap despite a prior profitable close', () => {
    const m = market();
    const c = m.candles[22 * 24]!;
    c.close = 200; c.high = 200;
    priceAfter(m, 22 * 24 + 1, 50);
    const r = simulatePatientAccount([m], 22 * DAY, 40 * DAY);
    expect(r.closed).toBe(0);
    expect(r.openPositions).toHaveLength(1);
  });

  it('skips averaging after a gap up and preserves the purchase slot for a lower price', () => {
    const m = market();
    const firstHour = 22 * 24;
    Object.assign(m.candles[firstHour]!, { close: 100, low: 100 });
    Object.assign(m.candles[firstHour + 1]!, { open: 130, high: 130, close: 100, low: 100 });
    priceAfter(m, firstHour + 2, 100);
    const r = simulatePatientAccount([m], 22 * DAY, 22 * DAY + 4 * HOUR);
    const buys = r.operations.filter(operation => operation.side === 'buy');
    expect(buys.map(operation => ({ time: operation.time, price: operation.price }))).toEqual([
      { time: 22 * DAY, price: 122 },
      { time: 22 * DAY + 2 * HOUR, price: 100 },
    ]);
    expect(r.openPositions[0]!.buys).toBe(2);
  });

  it('rejects invalid data, duplicate accounts and impossible minimum orders', () => {
    const a = market();
    expect(() => simulatePatientAccount([a, a], 22 * DAY, 40 * DAY)).toThrow();
    expect(() => simulatePatientAccount([a], 22 * DAY, 40 * DAY, { ...PATIENT_PLAN, maximumBuys: 0 })).toThrow();
    a.lot.minOrderAmt = 100;
    expect(simulatePatientAccount([a], 22 * DAY, 40 * DAY).operations).toHaveLength(0);
    a.candles.splice(10, 1);
    expect(() => simulatePatientAccount([a], 22 * DAY, 40 * DAY)).toThrow();
  });
});
