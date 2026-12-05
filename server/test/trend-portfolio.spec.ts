import { describe, expect, it } from 'vitest';
import { portfolioProfiles, simulateTrendPortfolio } from '../src/backtest/trend-portfolio.js';
import type { MarketHistory } from '../src/backtest/single-account.js';
const DAY = 86_400_000, HOUR = DAY / 24;
const profile = { horizons: [7, 14, 30], targetVolPct: 40, rebalanceDays: 1 };

/** Строит ровный рост для проверки причинности, бюджета и лотов портфеля. */
function market(symbol = 'TEST'): MarketHistory {
  return { symbol, lot: { minOrderAmt: 5, minOrderQty: 0, qtyStep: 0.001 },
    candles: Array.from({ length: 70 * 24 }, (_, i) => {
      const price = 100 + i / 240;
      return { time: i * HOUR, open: price, high: price, low: price, close: price, volume: 1 };
    }) };
}

describe('trend portfolio', () => {
  it('uses one 3000 account with real minimums and accounts for every fee', () => {
    const r = simulateTrendPortfolio([market('A'), market('B'), market('C')], 40 * DAY, 70 * DAY, profile);
    expect(r.startRub).toBe(3000);
    expect(r.cashRub).toBeGreaterThanOrEqual(0);
    expect(r.operations.length).toBeGreaterThan(0);
    expect(r.operations.every(o => o.price * o.quantity >= 5)).toBe(true);
    expect(r.feesRub).toBeCloseTo(r.operations.reduce((sum, o) => sum + o.feeRub, 0));
    const invested = r.operations.filter(o => o.time === 40 * DAY).reduce((sum, o) => sum + o.price * o.quantity * 80.5573 + o.feeRub, 0);
    expect(invested).toBeLessThan(3000);
    expect(r.positions.filter(p => p.quantity > 0)).toHaveLength(2);
  });

  it('does not change past operations, sizing or equity after future prices change', () => {
    const a = market(), b = market();
    for (const c of b.candles.slice(55 * 24)) Object.assign(c, { open: 20, high: 20, low: 20, close: 20 });
    const first = simulateTrendPortfolio([a], 40 * DAY, 70 * DAY, profile);
    const second = simulateTrendPortfolio([b], 40 * DAY, 70 * DAY, profile);
    expect(first.operations.filter(o => o.time < 55 * DAY)).toEqual(second.operations.filter(o => o.time < 55 * DAY));
    expect(first.curve.filter(p => p.time <= 55 * DAY)).toEqual(second.curve.filter(p => p.time <= 55 * DAY));
    expect(first.endRub).not.toBe(second.endRub);
  });

  it('records hourly low exposure and preserves the cost of open positions', () => {
    const m = market(); m.candles[50 * 24]!.low = 1;
    const r = simulateTrendPortfolio([m], 40 * DAY, 70 * DAY, profile);
    expect(r.conservativeDrawdownPct).toBeGreaterThan(30);
    expect(r.closeDrawdownPct).toBeLessThan(1);
    expect(r.positions[0]!.quantity).toBeGreaterThan(0);
  });

  it('retains an intrahour high in the conservative peak while close drawdown ignores it', () => {
    const m = market();
    m.candles[50 * 24]!.high *= 2;
    const r = simulateTrendPortfolio([m], 40 * DAY, 70 * DAY, profile);
    expect(r.conservativeDrawdownPct).toBeGreaterThan(25);
    expect(r.closeDrawdownPct).toBeLessThan(1);
  });

  it('skips nonexecutable orders and rejects invalid history', () => {
    const m = market(); m.lot.minOrderAmt = 100;
    const r = simulateTrendPortfolio([m], 40 * DAY, 70 * DAY, profile);
    expect(r.endRub).toBeCloseTo(3000);
    expect(r.operations).toHaveLength(0);
    expect(r.skippedOrders).toBeGreaterThan(0);
    m.candles.splice(3, 1);
    expect(() => simulateTrendPortfolio([m], 40 * DAY, 70 * DAY, profile)).toThrow();
    expect(portfolioProfiles()).toHaveLength(12);
  });

  it('preserves the cash reserve when changing leaders leaves an unsellable old position', () => {
    const markets = [market('A'), market('B'), market('C'), market('D')];
    for (const m of markets.slice(2)) {
      for (const c of m.candles) Object.assign(c, { open: 50, high: 50, low: 50, close: 50 });
    }
    for (let j = 0; j < markets.length; j++) {
      const price = [30, 80, 300, 310][j]!;
      for (const c of markets[j]!.candles.slice(50 * 24)) {
        Object.assign(c, { open: price, high: price, low: price, close: price });
      }
    }
    const r = simulateTrendPortfolio(markets, 40 * DAY, 52 * DAY, { ...profile, targetVolPct: 4000 });
    const old = r.positions.find(p => p.symbol === 'A')!;
    expect(old.quantity).toBeGreaterThan(0);
    expect(old.quantity * 30).toBeLessThan(5);
    expect(r.positions.find(p => p.symbol === 'B')!.quantity).toBeCloseTo(0);
    expect(r.operations.some(o => (o.symbol === 'C' || o.symbol === 'D') && o.side === 'buy')).toBe(true);
    expect(r.cashRub).toBeGreaterThanOrEqual(r.endRub * 0.1 - 1e-8);
  });

  it('carries money and positions across scheduled rule changes', () => {
    const m = market();
    const result = simulateTrendPortfolio([m], 40 * DAY, 70 * DAY, profile, undefined,
      [{ from: 40 * DAY, profile }, { from: 55 * DAY, profile: null }]);
    expect(result.operations.some(o => o.side === 'buy' && o.time === 40 * DAY)).toBe(true);
    expect(result.operations.some(o => o.side === 'sell' && o.time === 55 * DAY)).toBe(true);
    expect(result.endRub).toBeGreaterThan(3000);
    expect(result.positions[0]!.quantity).toBeCloseTo(0);
    expect(result.curve.filter(p => p.time > 55 * DAY).every(p => Math.abs(p.equityRub - result.endRub) < 1e-8)).toBe(true);
  });
});
