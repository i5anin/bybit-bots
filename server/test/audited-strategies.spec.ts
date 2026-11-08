import { describe, expect, it } from 'vitest';
import { ACTIVE_STRATEGIES } from '../src/trading/strategies/index.js';
import { donchianBreakout } from '../src/trading/strategies/trend.js';
import type { Candle } from '../src/trading/types.js';

/** Валидная история с устойчивым ростом для проверки защит выбранных стратегий. */
function history(): Candle[] {
  return Array.from({ length: 100 }, (_, i) => ({ time: i * 3_600_000,
    open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1 }));
}

describe.each(ACTIVE_STRATEGIES.map(factory => [factory().name, factory] as const))('%s', (_, factory) => {
  it('holds instead of trading invalid or unordered market data', () => {
    const corruptions: Partial<Candle>[] = [
      { close: NaN }, { high: Infinity }, { low: -1 }, { open: 0 },
      { high: 1 }, { low: 1000 }, { volume: -1 }, { time: 0 },
    ];
    for (const corruption of corruptions) {
      const candles = history();
      Object.assign(candles.at(-1)!, corruption);
      expect(factory().signal(candles)).toBe('hold');
    }
    expect(factory().signal([])).toBe('hold');
  });
});

describe('Donchian breakout channel', () => {
  it('does not include the breakout candle high in the previous channel', () => {
    const candles = history().slice(0, 21);
    const last = candles.at(-1)!;
    Object.assign(last, { open: 125, close: 126, high: 200, low: 120 });
    expect(donchianBreakout().signal(candles)).toBe('buy');
  });

  it('requires twenty previous candles and keeps equality inside the channel', () => {
    const candles = history().slice(0, 21);
    const previousHigh = Math.max(...candles.slice(0, -1).map(c => c.high));
    Object.assign(candles.at(-1)!, { close: previousHigh, high: previousHigh + 1 });
    expect(donchianBreakout().signal(candles)).toBe('hold');
    expect(donchianBreakout().signal(candles.slice(1))).toBe('hold');
  });
});
