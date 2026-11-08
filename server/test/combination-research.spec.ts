import { describe, expect, it } from 'vitest';
import { Ledger } from '../src/trading/ledger.js';
import { combinationProfiles, prepareResearchMarket, RESEARCH_COSTS, simulateCombination,
  type CombinationProfile, type Feature, type ResearchMarket } from '../src/backtest/combination-research.js';
import type { Candle } from '../src/trading/types.js';

const HOUR = 3_600_000;
const profile: CombinationProfile = { mode: 'pullback', stopPct: 3, trailingPct: 0, takePct: 0, maxHoldHours: 336 };
const lot = { minOrderAmt: 5, minOrderQty: 0, qtyStep: 0.001 };

/** Создаёт валидные равномерные свечи для тестов исполнения и временной причинности. */
function candles(count = 400): Candle[] {
  return Array.from({ length: count }, (_, i) => ({ time: i * HOUR,
    open: 100, close: 100, high: 100, low: 100, volume: 1 }));
}

/** Задаёт тестовый сигнал с известным моментом доступности; не читает будущие цены. */
function signal(buy: boolean, sell: boolean, momentumPct = 0): Feature {
  return { buy: { rebound: buy, breakout: buy, pullback: buy, hybrid: buy, consensus: buy, range: buy, regime: buy },
    sell: { rebound: sell, breakout: sell, pullback: sell, hybrid: sell, consensus: sell, range: sell, regime: sell }, momentumPct };
}

/** Подготавливает один вход и выход для сопоставления симулятора с настоящим Ledger. */
function market(symbol = 'TESTUSDT'): ResearchMarket {
  const source = candles();
  for (let i = 320; i < source.length; i++) {
    Object.assign(source[i]!, { open: 110, high: 110, low: 110, close: 110 });
  }
  const result = prepareResearchMarket(symbol, lot, source);
  result.features.fill(null);
  result.features[299] = signal(true, false);
  result.features[319] = signal(false, true);
  return result;
}

describe('combination research', () => {
  it('executes on the next opening and accounts for both commissions and final cash', () => {
    const result = simulateCombination([market()], 300 * HOUR, 360 * HOUR, profile);
    const expected = new Ledger(1000 / RESEARCH_COSTS.rubPerUsdt, { ...RESEARCH_COSTS, lot });
    expected.buy(100); expected.sell(110);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]).toMatchObject({ entryTime: 300 * HOUR, exitTime: 320 * HOUR, entryPrice: 100, exitPrice: 110 });
    expect(result.endRub).toBeCloseTo(expected.cash * RESEARCH_COSTS.rubPerUsdt);
    expect(result.feesRub).toBeCloseTo(expected.feesPaid * RESEARCH_COSTS.rubPerUsdt);
    expect(result.pnlRub).toBeCloseTo(result.trades[0]!.pnlRub);
  });

  it('uses one balance and at most one position across simultaneous signals', () => {
    const a = market('AUSDT'), b = market('BUSDT');
    b.features[299] = signal(true, false, 10);
    const result = simulateCombination([a, b], 300 * HOUR, 360 * HOUR, profile);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.symbol).toBe('BUSDT');
  });

  it('does not force a minimum order above the half-account exposure limit', () => {
    const result = simulateCombination([market()], 300 * HOUR, 360 * HOUR, profile, { ...RESEARCH_COSTS, startRub: 500 });
    expect(result.trades).toHaveLength(0);
    expect(result.endRub).toBe(500);
  });

  it('keeps the entry regime for exits after the market regime changes', () => {
    const m = market();
    m.features[299]!.buy.range = false;
    m.features[309] = signal(false, false);
    m.features[309]!.sell.range = true;
    const result = simulateCombination([m], 300 * HOUR, 360 * HOUR, { ...profile, mode: 'regime' });
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.exitTime).toBe(320 * HOUR);
  });

  it('stops further entries after a gap breaches the account limit', () => {
    const m = market();
    for (let i = 301; i < 360; i++) Object.assign(m.candles[i]!, { open: 80, high: 80, low: 80, close: 80 });
    m.features[330] = signal(true, false);
    const result = simulateCombination([m], 300 * HOUR, 360 * HOUR, profile, { ...RESEARCH_COSTS, accountDrawdownPct: 1 });
    expect(result.halted).toBe(true);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0]!.reason).toBe('account-stop');
    expect(result.maxDrawdownPct).toBeGreaterThan(1);
  });

  it('liquidates an open position at the end with a sell commission', () => {
    const m = market(); m.features[319] = null;
    const result = simulateCombination([m], 300 * HOUR, 310 * HOUR, profile);
    expect(result.trades[0]!.reason).toBe('end');
    expect(result.trades[0]!.exitTime).toBe(310 * HOUR);
    expect(result.feesRub).toBeGreaterThan(0);
    expect(result.curve.at(-1)!.equityRub).toBe(result.endRub);
  });

  it('does not alter earlier features when later candles change', () => {
    const first = candles(1200), changed = candles(1200);
    for (let i = 1100; i < changed.length; i++) Object.assign(changed[i]!, { open: 200, high: 200, low: 200, close: 200 });
    const a = prepareResearchMarket('TESTUSDT', lot, first, 4);
    const b = prepareResearchMarket('TESTUSDT', lot, changed, 4);
    expect(a.features.slice(0, 1100)).toEqual(b.features.slice(0, 1100));
    expect(a.features[963]).not.toBeNull();
    expect(a.features[962]).toBeNull();
    expect(a.features[964]).toBeNull();
  });

  it('rejects missing hours, misaligned markets and unknown lot rules', () => {
    const missing = candles(); missing.splice(20, 1);
    expect(() => prepareResearchMarket('TESTUSDT', lot, missing)).toThrow('Пропуск');
    expect(() => prepareResearchMarket('TESTUSDT', { ...lot, minOrderAmt: Infinity }, candles())).toThrow('лот');
    const a = market('AUSDT'), b = market('BUSDT'); b.candles[350]!.time += HOUR;
    expect(() => simulateCombination([a, b], 300 * HOUR, 360 * HOUR, profile)).toThrow('выровнены');
  });

  it('generates a bounded and distinct set of sixteen profiles per family', () => {
    const profiles = combinationProfiles('hybrid');
    expect(profiles).toHaveLength(16);
    expect(new Set(profiles.map(p => JSON.stringify(p))).size).toBe(16);
  });
});
