import assert from 'node:assert/strict';
import { reversionProfiles } from './linear-reversion.js';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LINEAR_COSTS, simulateLinearTrend, type LinearHistory } from './linear-trend.js';

const DAY = 86_400_000;
const PLAN = { date: '2026-11-08', symbols: ['SOLUSDT', 'DOGEUSDT'], options: LINEAR_COSTS,
  from: Date.parse('2023-04-01T00:00:00Z'), split: Date.parse('2025-01-01T00:00:00Z'),
  to: Date.parse('2026-11-08T00:00:00Z'), profiles: reversionProfiles(),
  criteria: { cagrPct: 30, maximumDrawdownPct: 20, positiveCalendarPeriods: true,
    noAssumedLiquidation: true, positiveDoubleCosts: true },
  exposure: 'До 50% капитала при входе, затем размер контракта фиксирован до закрытия.',
  selection: 'CAGR минус двойная максимальная просадка; только разработка; при отсутствии прошедших — диагностический лучший.',
  limitations: 'Историческая ретроспектива, не реальная торговля. Mark.open на границе часа приближает mark в расчёте funding. Текущие лоты и фиксированный RUB/USDT.',
};

/** Вычисляет показатели непрерывного счёта, не обнуляя его на границах лет. */
function metrics(result: ReturnType<typeof simulateLinearTrend>, from: number, to: number) {
  const values = new Map([{ time: from, equityRub: PLAN.options.startRub }, ...result.curve].map(p => [p.time, p.equityRub]));
  const calendar: { from: number; to: number; pct: number }[] = [];
  let start = from;
  while (start < to) {
    const end = Math.min(Date.UTC(new Date(start).getUTCFullYear() + 1, 0, 1), to);
    calendar.push({ from: start, to: end, pct: (values.get(end)! / values.get(start)! - 1) * 100 });
    start = end;
  }
  let worstRolling365Pct: number | null = null;
  for (const point of result.curve) {
    const earlier = values.get(point.time - 365 * DAY);
    if (earlier !== undefined && earlier > 0) {
      const pct = (point.equityRub / earlier - 1) * 100;
      worstRolling365Pct = worstRolling365Pct === null ? pct : Math.min(worstRolling365Pct, pct);
    }
  }
  const { trades, entries, fundingEvents, curve, ...rest } = result;
  return { ...rest, closed: trades.length, calendar, worstRolling365Pct };
}

/** Применяет до расчёта зафиксированные условия результата к обоим периодам. */
function passes(result: ReturnType<typeof metrics>): boolean {
  return result.cagrPct >= PLAN.criteria.cagrPct && result.maxDrawdownPct <= PLAN.criteria.maximumDrawdownPct
    && result.calendar.every(period => period.pct > 0) && !result.liquidated;
}

/** Фиксирует данные и код, выбирает один из 12 профилей и проверяет последующий
 * период. Не перезаписывает артефакты и не изменяет работающие стратегии.
 */
export async function main(): Promise<void> {
  const dir = fileURLToPath(new URL('../../../builds/research-30/', import.meta.url));
  const markets: LinearHistory[] = [];
  const hashes: Record<string, string> = {};
  for (const symbol of PLAN.symbols) {
    const raw = await readFile(`${dir}/linear-20261108/${symbol}.json`, 'utf8');
    hashes[symbol] = createHash('sha256').update(raw).digest('hex');
    const market = JSON.parse(raw) as LinearHistory;
    assert.equal(market.symbol, symbol); markets.push(market);
  }
  const sources: Record<string, { code: string; sha256: string }> = {};
  for (const name of ['./linear-trend.ts', './linear-reversion.ts', './linear-reversion-cli.ts', '../trading/strategies/valid-window.ts', '../trading/types.ts']) {
    const code = await readFile(new URL(name, import.meta.url), 'utf8');
    sources[name] = { code, sha256: createHash('sha256').update(code).digest('hex') };
  }
  await writeFile(`${dir}/linear-reversion-3000-20261108-plan.json`, JSON.stringify({ plan: PLAN, hashes, sources }, null, 2), { flag: 'wx' });
  const trials = PLAN.profiles.map(profile => {
    const result = metrics(simulateLinearTrend(markets, PLAN.from, PLAN.split, profile), PLAN.from, PLAN.split);
    return { profile, result, score: result.cagrPct - 2 * result.maxDrawdownPct, passes: passes(result) };
  });
  const eligible = trials.filter(t => t.passes);
  const selected = [...(eligible.length ? eligible : trials)].sort((a, b) => b.score - a.score)[0]!;
  await writeFile(`${dir}/linear-reversion-3000-20261108-screen.json`, JSON.stringify({ trials, eligible: eligible.length, selected }, null, 2), { flag: 'wx' });
  const validation = simulateLinearTrend(markets, PLAN.split, PLAN.to, selected.profile);
  const stress = simulateLinearTrend(markets, PLAN.split, PLAN.to, selected.profile,
    { ...PLAN.options, feePct: PLAN.options.feePct * 2, slippagePct: PLAN.options.slippagePct * 2 });
  const validationMetrics = metrics(validation, PLAN.split, PLAN.to), stressMetrics = metrics(stress, PLAN.split, PLAN.to);
  const accepted = eligible.length > 0 && passes(validationMetrics) && stress.pnlRub > 0 && !stress.liquidated;
  const cut = Date.parse('2025-07-01T00:00:00Z');
  const altered = markets.map(m => ({ ...m,
    candles: m.candles.map(c => c.time < cut ? c : { ...c, open: c.open * 2, high: c.high * 2, low: c.low * 2, close: c.close * 2 }),
    markCandles: m.markCandles.map(c => c.time < cut ? c : { ...c, open: c.open * 2, high: c.high * 2, low: c.low * 2, close: c.close * 2 }),
    funding: m.funding.map(f => f.time < cut ? f : { ...f, rate: -f.rate }),
  }));
  const changed = simulateLinearTrend(altered, PLAN.split, PLAN.to, selected.profile);
  assert.deepEqual(validation.entries.filter(e => e.time < cut), changed.entries.filter(e => e.time < cut));
  assert.deepEqual(validation.curve.filter(p => p.time <= cut), changed.curve.filter(p => p.time <= cut));
  assert.deepEqual(validation.fundingEvents.filter(f => f.time < cut), changed.fundingEvents.filter(f => f.time < cut));
  assert.deepEqual(validation.trades.filter(t => t.exitTime < cut), changed.trades.filter(t => t.exitTime < cut));
  await writeFile(`${dir}/linear-reversion-3000-20261108-results.json`, JSON.stringify({ plan: PLAN, hashes, selected,
    eligible: eligible.length, validation, validationMetrics, stress, stressMetrics, accepted,
    causality: { cut, pastEntriesCurveFundingAndClosedTradesIdentical: true } }, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ trials: trials.length, eligible: eligible.length, selected, validationMetrics, stressMetrics, accepted }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
