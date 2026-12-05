import { describe, expect, it } from 'vitest';
import { LINEAR_COSTS, linearProfiles, simulateLinearTrend, type LinearHistory } from '../src/backtest/linear-trend.js';
import { reversionProfiles, reversionZScore } from '../src/backtest/linear-reversion.js';
const HOUR = 3_600_000, DAY = 24 * HOUR;
const profile = { lookbackDays: 7, averageDays: 20, stopPct: 6 };

/** Формирует согласованные часовые цены и события финансирования для проверки кошелька. */
function market(falling = false): LinearHistory {
  const candles = Array.from({ length: 45 * 24 }, (_, i) => {
    const price = falling ? 100 - i / 48 : 100 + i / 48;
    return { time: i * HOUR, open: price, high: price, low: price, close: price, volume: 1 };
  });
  return { symbol: 'TESTUSDT', candles, markCandles: structuredClone(candles),
    lot: { minOrderAmt: 5, minOrderQty: 0.001, qtyStep: 0.001 },
    funding: Array.from({ length: 45 * 3 }, (_, i) => ({ time: i * 8 * HOUR, rate: 0.001 })) };
}

describe('fully reserved linear trend research', () => {
  it('caps entry notional and reconciles short profit, commissions and actual funding', () => {
    const result = simulateLinearTrend([market(true)], 22 * DAY, 40 * DAY, profile);
    expect(result.entries[0]!.direction).toBe(-1);
    expect(result.entries.every(e => e.notionalRub <= e.walletBeforeRub * 0.5 + 1e-8)).toBe(true);
    expect(result.fundingRub).toBeGreaterThan(0);
    expect(result.feesRub).toBeGreaterThan(0);
    expect(result.pnlRub).toBeCloseTo(result.trades.reduce((sum, t) => sum + t.pnlRub, 0), 8);
    expect(result.fundingRub).toBeCloseTo(result.fundingEvents.reduce((sum, f) => sum + f.amountRub, 0), 8);
    expect(result.fundingEvents[0]!.time).toBe(22 * DAY + 8 * HOUR);
    expect(result.fundingEvents.every(f => f.time < 40 * DAY)).toBe(true);
    expect(result.liquidated).toBe(false);
  });

  it('charges longs positive funding and honours minimum order rules', () => {
    const m = market();
    const result = simulateLinearTrend([m], 22 * DAY, 40 * DAY, profile);
    expect(result.entries[0]!.direction).toBe(1);
    expect(result.fundingRub).toBeLessThan(0);
    m.lot.minOrderAmt = 100;
    expect(simulateLinearTrend([m], 22 * DAY, 40 * DAY, profile).endRub).toBeCloseTo(3000);
  });

  it('keeps past entries, funding and valuations when future prices change', () => {
    const a = market(), b = market();
    for (const candles of [b.candles, b.markCandles]) for (const c of candles.slice(30 * 24)) {
      c.open *= 3; c.high *= 3; c.low *= 3; c.close *= 3;
    }
    for (const funding of b.funding.filter(f => f.time >= 30 * DAY)) funding.rate = -0.01;
    const before = simulateLinearTrend([a], 22 * DAY, 40 * DAY, profile);
    const after = simulateLinearTrend([b], 22 * DAY, 40 * DAY, profile);
    expect(before.entries.filter(e => e.time < 30 * DAY)).toEqual(after.entries.filter(e => e.time < 30 * DAY));
    expect(before.fundingEvents.filter(f => f.time < 30 * DAY)).toEqual(after.fundingEvents.filter(f => f.time < 30 * DAY));
    expect(before.curve.filter(p => p.time <= 30 * DAY)).toEqual(after.curve.filter(p => p.time <= 30 * DAY));
  });

  it('flags liquidation across a short gap before voluntary stop and prevents new entries', () => {
    const m = market(true);
    for (const candles of [m.candles, m.markCandles]) for (const c of candles.slice(22 * 24 + 1)) {
      Object.assign(c, { open: 400, high: 400, low: 400, close: 400 });
    }
    const result = simulateLinearTrend([m], 22 * DAY, 40 * DAY, profile);
    expect(result.liquidated).toBe(true);
    expect(result.trades[0]!.reason).toBe('assumed-liquidation');
    expect(result.entries).toHaveLength(1);
    expect(result.maxDrawdownPct).toBeGreaterThan(100);
  });

  it('rejects mismatched mark clocks and generates only twelve declared profiles', () => {
    expect(linearProfiles()).toHaveLength(12);
    const m = market(); m.markCandles[10]!.time += 1;
    expect(() => simulateLinearTrend([m], 22 * DAY, 40 * DAY, profile)).toThrow();
    const missingFunding = market(); missingFunding.funding.splice(70, 1);
    expect(() => simulateLinearTrend([missingFunding], 22 * DAY, 40 * DAY, profile)).toThrow();
    expect(() => simulateLinearTrend([market()], 22 * DAY, 40 * DAY, profile,
      { ...LINEAR_COSTS, slippagePct: 101 })).toThrow();
  });

  it('executes reversion after known deviations and exits on a later mean crossing', () => {
    const m = market();
    for (let i = 21 * 24; i < 22 * 24; i++) {
      const price = i < 22 * 24 - 4 ? 100 : 80;
      for (const candles of [m.candles, m.markCandles]) Object.assign(candles[i]!, { open: price, high: price, low: price, close: price });
    }
    for (let i = 22 * 24; i < m.candles.length; i++) {
      const price = i < 22 * 24 + 4 ? 80 : 100;
      for (const candles of [m.candles, m.markCandles]) Object.assign(candles[i]!, { open: price, high: price, low: price, close: price });
    }
    const p = { ...reversionProfiles()[0]!, windowHours: 24, zThreshold: 1.5 };
    expect(reversionZScore(m.candles, 22 * 24, 24)).toBeLessThan(-1.5);
    const r = simulateLinearTrend([m], 22 * DAY, 24 * DAY, p);
    expect(r.entries[0]!.time).toBe(22 * DAY);
    expect(r.entries[0]!.direction).toBe(1);
    expect(r.trades[0]!.reason).toBe('mean-cross');
    expect(r.trades[0]!.exitTime).toBe(22 * DAY + 8 * HOUR);
    expect(reversionProfiles()).toHaveLength(12);
  });
});
