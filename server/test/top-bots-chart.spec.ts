import { describe, expect, it, vi } from 'vitest';
import type { BotStats, Stats, TradeRow } from '../src/stats/stats.types.js';
import { buildTopBotsChart, renderTopBotsSvg } from '../src/telegram/top-bots-chart.js';

const NOW = Date.UTC(2026, 10, 2, 12);
/** Создаёт полный снимок тестового счёта, чтобы проверить нормализацию и порядок лидеров. */
function bot(name: string, profit: number, symbol = 'TESTUSDT'): BotStats {
  return { key: `${symbol}:${name}`, name, symbol, isMeta: false, equity: 100,
    equityRub: 10000 + profit, pnlRub: profit, pnlPct: profit / 100, pnlRubPct: profit / 100,
    aprPct: 30, cash: 90, position: 1, entryPrice: 1, trades: 2, fees: 0.01,
    leader: null, spark: [] };
}

describe('top bot report chart', () => {
  it('shows price panels, normalized totals and years instead of aggregate bars', () => {
    const svg = renderTopBotsSvg([{ bot: bot('RSI & <test>', 100),
      prices: [{ time: NOW - 3600000, price: 1 }, { time: NOW, price: 1.1 }],
      trades: [{ time: NOW - 1800000, price: 1.5, side: 'sell' }] }], NOW);
    expect(svg).toContain('RSI &amp; &lt;test&gt;');
    expect(svg).toContain('+10,00 ₽');
    expect(svg).toContain('годовых +30.0%');
    expect(svg).toContain('комиссии');
    expect(svg).toContain('<polygon');
    expect(svg).not.toContain('Стратегии: сумма');
    expect(svg).toContain('Старт 1 000 ₽ — пропорциональный расчёт');
  });

  it('selects three individual leaders and fetches a shared pair once', async () => {
    const stats = { bots: [bot('lowest', -100), bot('second', 20), bot('first', 30), bot('third', 10, 'OTHERUSDT')] } as Stats;
    const klines = vi.fn(async () => [{ time: NOW - 1800000, open: 1, high: 2, low: 1, close: 1, volume: 1 },
      { time: NOW - 900000, open: 1, high: 2, low: 1, close: 2, volume: 1 }]);
    const png = await buildTopBotsChart(stats, [], { klines }, NOW);
    expect(png!.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(klines).toHaveBeenCalledTimes(2);
    expect(klines).toHaveBeenCalledWith('TESTUSDT', '15', 289);
    expect(klines).toHaveBeenCalledWith('OTHERUSDT', '15', 289);
  });

  it('returns no chart for an empty engine and survives a missing price feed', async () => {
    const klines = vi.fn(async () => { throw new Error('offline'); });
    expect(await buildTopBotsChart({ bots: [] } as unknown as Stats, [], { klines }, NOW)).toBeNull();
    expect(klines).not.toHaveBeenCalled();
    const png = await buildTopBotsChart({ bots: [bot('RSI', 10)] } as Stats, [], { klines }, NOW);
    expect(png!.length).toBeGreaterThan(100);
  });

  it('includes an older entry of the selected bot without mixing another strategy', async () => {
    const selected = bot('RSI', 10);
    const rows: TradeRow[] = [
      { time: new Date(NOW - 4 * 86400000).toISOString(), symbol: selected.symbol,
        bot: selected.name, side: 'buy', price: '1', pnlPct: '', runId: 'r' },
      { time: new Date(NOW - 20 * 86400000).toISOString(), symbol: selected.symbol,
        bot: 'another strategy', side: 'buy', price: '2', pnlPct: '', runId: 'r' },
    ];
    const klines = vi.fn(async () => []);
    await buildTopBotsChart({ bots: [selected] } as Stats, rows, { klines }, NOW);
    expect(klines).toHaveBeenCalledWith('TESTUSDT', '15', 389);
  });
});
