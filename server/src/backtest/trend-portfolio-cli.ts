import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { portfolioProfiles, PORTFOLIO_COSTS, simulateTrendPortfolio } from './trend-portfolio.js';
import type { MarketHistory } from './single-account.js';
type Result = ReturnType<typeof simulateTrendPortfolio>;
const DAY = 86_400_000;

/** Вычисляет метрики последовательного счёта без сброса на границах годов. */
function metrics(result: Result, from: number, to: number) {
  const daily = [{ time: from, equityRub: result.startRub }, ...result.curve.filter(p => p.time % DAY === 0)];
  const years = [];
  let start = from, value = result.startRub;
  while (start < to) {
    const end = Math.min(to, Date.UTC(new Date(start).getUTCFullYear() + 1, 0, 1));
    const final = daily.find(p => p.time === end)!.equityRub;
    years.push({ from: start, to: end, returnPct: (final / value - 1) * 100 });
    start = end; value = final;
  }
  const rolling = daily.slice(365).map((p, i) => (p.equityRub / daily[i]!.equityRub - 1) * 100);
  return { endRub: result.endRub, pnlRub: result.pnlRub, cagrPct: result.cagrPct,
    maxDrawdownPct: result.conservativeDrawdownPct, closeDrawdownPct: result.closeDrawdownPct,
    feesRub: result.feesRub, operations: result.operations.length,
    worstRollingYearPct: rolling.length ? Math.min(...rolling) : null, years };
}

/** Фиксирует 12 профилей, выбирает на разработке, затем проверяет одного.
 * Данные ранее использовались: это ретроспективный отбор кандидата, не новый
 * независимый контроль. Все отказы сохраняются; успешное число не отменяет риск.
 */
export async function main(): Promise<void> {
  const directory = fileURLToPath(new URL('../../../builds/research-30/', import.meta.url));
  const from = Date.parse('2023-09-01T00:00:00Z'), split = Date.parse('2025-01-01T00:00:00Z');
  const to = Date.parse('2026-11-08T00:00:00Z');
  const symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT'];
  const markets: MarketHistory[] = [], hashes: Record<string, string> = {};
  for (const symbol of symbols) {
    const raw = await readFile(`${directory}/core-extended-20261108/${symbol}.json`, 'utf8');
    const market = JSON.parse(raw) as MarketHistory;
    if (market.symbol !== symbol) throw new Error('Неверная пара');
    markets.push(market); hashes[symbol] = createHash('sha256').update(raw).digest('hex');
  }
  const code: Record<string, string> = {};
  for (const file of ['./trend-portfolio.ts', './trend-portfolio-cli.ts', '../trading/strategies/valid-window.ts']) {
    code[file] = await readFile(new URL(file, import.meta.url), 'utf8');
  }
  const plan = { startRub: 3000, from, split, to, symbols, profiles: portfolioProfiles(), costs: PORTFOLIO_COSTS,
    criteria: { cagrPct: 30, maxDrawdownPct: 20, minimumOperations: 20, eachYearPositive: true }, hashes, code };
  await writeFile(`${directory}/portfolio-3000-20261108-v3-plan.json`, JSON.stringify(plan, null, 2), { flag: 'wx' });
  /** Общие заранее заданные критерии для разработки и контроля. */
  function passes(m: ReturnType<typeof metrics>): boolean {
    return m.cagrPct >= 30 && m.maxDrawdownPct <= 20 && m.operations >= 20 && m.years.every(y => y.returnPct > 0);
  }
  const trials = plan.profiles.map(profile => {
    const result = metrics(simulateTrendPortfolio(markets, from, split, profile), from, split);
    return { profile, result, score: result.cagrPct - 2 * result.maxDrawdownPct };
  });
  const eligible = trials.filter(t => passes(t.result));
  const selected = [...(eligible.length ? eligible : trials)].sort((a, b) => b.score - a.score)[0]!;
  await writeFile(`${directory}/portfolio-3000-20261108-v3-screen.json`, JSON.stringify({ trials, selected, eligible: eligible.length }, null, 2), { flag: 'wx' });
  const validation = simulateTrendPortfolio(markets, split, to, selected.profile);
  const stress = simulateTrendPortfolio(markets, split, to, selected.profile,
    { ...PORTFOLIO_COSTS, feePct: 0.2, slippagePct: 0.04 });
  const delayed = simulateTrendPortfolio(markets, split, to, { ...selected.profile, signalDelayDays: 1 });
  const summary = { eligible: eligible.length, selected, validation: metrics(validation, split, to),
    stress: metrics(stress, split, to), delayed: metrics(delayed, split, to),
    accepted: passes(selected.result) && passes(metrics(validation, split, to))
      && stress.pnlRub > 0 && stress.conservativeDrawdownPct <= 20 && delayed.pnlRub > 0 };
  await writeFile(`${directory}/portfolio-3000-20261108-v3-results.json`, JSON.stringify({ summary, validation, stress, delayed }, null, 2), { flag: 'wx' });
  console.log(JSON.stringify(summary));
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
