import { describe, expect, it } from 'vitest';
import { rotationProfiles, rotationScore, simulateRotation, type RotationProfile } from '../src/backtest/momentum-rotation.js';
import type { MarketHistory } from '../src/backtest/single-account.js';
import { RESEARCH_COSTS } from '../src/backtest/combination-research.js';
const HOUR = 3_600_000, DAY = 24 * HOUR;
const profile: RotationProfile = { lookbackDays: 1, averageDays: 2, rebalanceDays: 1, stopPct: 10 };

/** Создаёт часовой рынок с положительным суточным импульсом для проверки правил ротации. */
function market(symbol = 'TESTUSDT', growth = 1): MarketHistory {
  return { symbol, lot: { minOrderAmt: 1, minOrderQty: 0, qtyStep: 0.001 },
    candles: Array.from({ length: 20 * 24 }, (_, i) => {
      const price = 100 + Math.floor(i / 24) * growth;
      return { time: i * HOUR, open: price, high: price, low: price, close: price, volume: 1 };
    }) };
}

describe('momentum rotation', () => {
  it('uses only past daily closes when scoring today', () => {
    const a = market(), b = market();
    for (const c of b.candles.slice(4 * 24)) Object.assign(c, { open: 200, high: 200, low: 200, close: 200 });
    expect(rotationScore(a, 4 * 24, profile)).toBe(rotationScore(b, 4 * 24, profile));
  });

  it('keeps earlier trades and equity unchanged when all future candles change', () => {
    const original = market(), changed = market();
    const cut = 8 * DAY;
    for (const candle of changed.candles.filter(c => c.time >= cut)) {
      Object.assign(candle, { open: 20, high: 20, low: 20, close: 20 });
    }
    const before = simulateRotation([original], 4 * DAY, 15 * DAY, profile);
    const after = simulateRotation([changed], 4 * DAY, 15 * DAY, profile);
    expect(before.trades[0]!.entryTime).toBeLessThan(cut);
    expect(before.curve.filter(p => p.time <= cut)).toEqual(after.curve.filter(p => p.time <= cut));
    expect(before.trades.filter(t => t.exitTime < cut)).toEqual(after.trades.filter(t => t.exitTime < cut));
    expect(before.trades[0]!.entryTime).toBe(after.trades[0]!.entryTime);
    expect(before.trades[0]!.quantity).toBe(after.trades[0]!.quantity);
    expect(before.endRub).not.toBe(after.endRub);
  });

  it('invests at most half of one account rather than independent balances', () => {
    const result = simulateRotation([market('AUSDT', 2), market('BUSDT', 1)], 4 * DAY, 12 * DAY, profile);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.symbol).toBe('AUSDT');
    expect(result.trades[0]!.reason).toBe('end');
    const t = result.trades[0]!;
    const entryCost = t.quantity * t.entryPrice * (1 + RESEARCH_COSTS.slippagePct / 100) * (1 + RESEARCH_COSTS.feePct / 100);
    expect(entryCost * RESEARCH_COSTS.rubPerUsdt).toBeLessThanOrEqual(500);
    expect(entryCost * RESEARCH_COSTS.rubPerUsdt).toBeGreaterThan(490);
    expect(result.pnlRub).toBeCloseTo(t.pnlRub);
    expect(result.curve.at(-1)!.equityRub).toBe(result.endRub);
    expect(result.feesRub).toBeGreaterThan(0);
  });

  it('stays in cash when an executable minimum exceeds the position budget', () => {
    const m = market(); m.lot.minOrderAmt = 10;
    const r = simulateRotation([m], 4 * DAY, 12 * DAY, profile);
    expect(r.endRub).toBe(1000);
    expect(r.trades).toHaveLength(0);
  });

  it('does not claim a hard drawdown cap across price gaps', () => {
    const m = market();
    for (const c of m.candles.slice(4 * 24 + 1)) Object.assign(c, { open: 50, high: 50, low: 50, close: 50 });
    const r = simulateRotation([m], 4 * DAY, 12 * DAY, profile, { ...RESEARCH_COSTS, accountDrawdownPct: 5 });
    expect(r.halted).toBe(true);
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0]!.reason).toBe('account-stop');
    expect(r.maxDrawdownPct).toBeGreaterThan(5);
  });

  it('rejects gaps and generates 36 distinct profiles', () => {
    const m = market(); m.candles.splice(100, 1);
    expect(() => simulateRotation([m], 4 * DAY, 12 * DAY, profile)).toThrow('история');
    expect(new Set(rotationProfiles().map(p => JSON.stringify(p))).size).toBe(36);
    expect(new Set(rotationProfiles('fast').map(p => JSON.stringify(p))).size).toBe(36);
    expect(rotationProfiles('fast').every(p => p.lookbackDays <= 14 && p.stopPct > 0)).toBe(true);
  });

  it('can resume after quarantine without erasing the earlier global drawdown', () => {
    const m = market();
    for (let i = 4 * 24 + 1; i < m.candles.length; i++) {
      const price = i < 6 * 24 ? 50 : 120 + Math.floor(i / 24);
      Object.assign(m.candles[i]!, { open: price, high: price, low: price, close: price });
    }
    const result = simulateRotation([m], 4 * DAY, 15 * DAY, profile,
      { ...RESEARCH_COSTS, accountDrawdownPct: 5, restartAfterDays: 1 });
    expect(result.trades.length).toBeGreaterThanOrEqual(2);
    expect(result.trades[1]!.entryTime).toBeGreaterThanOrEqual(result.trades[0]!.exitTime + DAY);
    expect(result.maxDrawdownPct).toBeGreaterThan(25);
  });

  it('protects accumulated position gains using only an already observed peak', () => {
    const m = market();
    for (let i = 4 * 24 + 1; i < 4 * 24 + 3; i++) Object.assign(m.candles[i]!, { open: 150, high: 150, low: 150, close: 150 });
    for (let i = 4 * 24 + 3; i < m.candles.length; i++) Object.assign(m.candles[i]!, { open: 135, high: 135, low: 135, close: 135 });
    const result = simulateRotation([m], 4 * DAY, 5 * DAY,
      { ...profile, stopPct: 0, trailingPct: 6 });
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.reason).toBe('trailing');
    expect(result.trades[0]!.exitTime).toBe((4 * 24 + 3) * HOUR);
    expect(result.trades[0]!.pnlRub).toBeGreaterThan(0);
  });
});
