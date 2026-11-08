import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rotationProfiles, simulateRotation, type RotationProfile } from './momentum-rotation.js';
import { RESEARCH_COSTS, type CombinationResult } from './combination-research.js';
import type { MarketHistory } from './single-account.js';

const PLAN = { revision: 11, diagnostic: true, pace: 'fast' as const, dataset: 'rotation-extended', trailingPct: [6, 12, 18],
  symbols: ['XRPUSDT', 'ADAUSDT', 'LTCUSDT', 'BCHUSDT'],
  from: Date.parse('2023-01-01T00:00:00Z'), split: Date.parse('2025-10-30T00:00:00Z'),
  to: Date.parse('2026-11-02T00:00:00Z'), options: { ...RESEARCH_COSTS, accountDrawdownPct: 12, restartAfterDays: 30 },
  targetAnnualPct: 30, maxDrawdownPct: 20, minimumClosed: 20,
};

/** Извлекает показатели без тяжёлых сделок/рядов для журнала всех попыток. */
function metrics(result: CombinationResult) {
  const { curve, trades, ...rest } = result;
  return { ...rest, closed: trades.length };
}

/** Проверяет фиксированные критерии, не меняя их после просмотра контроля. */
function passes(result: ReturnType<typeof metrics>): boolean {
  return result.annualPct >= PLAN.targetAnnualPct && result.maxDrawdownPct <= PLAN.maxDrawdownPct
    && result.closed >= PLAN.minimumClosed && result.firstHalfPct > 0 && result.lastHalfPct > 0 && !result.halted;
}

/** Отбирает ротацию на новых четырёх парах и проверяет одного кандидата отдельно.
 * План и хеши записываются до расчёта; файлы эксклюзивные, прежние эксперименты
 * не меняются. Контрольные сделки не участвуют в ранжировании профилей.
 */
export async function main(): Promise<void> {
  const dir = fileURLToPath(new URL('../../../builds/research-30/', import.meta.url));
  const markets: MarketHistory[] = [];
  const hashes: Record<string, string> = {};
  for (const symbol of PLAN.symbols) {
    const raw = await readFile(`${dir}/${PLAN.dataset}/${symbol}.json`, 'utf8');
    hashes[symbol] = createHash('sha256').update(raw).digest('hex');
    const market = JSON.parse(raw) as MarketHistory;
    if (market.symbol !== symbol) throw new Error('Неверная пара');
    markets.push(market);
  }
  const code = await readFile(new URL('./momentum-rotation.ts', import.meta.url), 'utf8');
  const codeHash = createHash('sha256').update(code).digest('hex');
  await writeFile(`${dir}/rotation-plan-v${PLAN.revision}.json`, JSON.stringify({ plan: PLAN, hashes, codeHash, code }, null, 2), { flag: 'wx' });
  const trials: { profile: RotationProfile; result: ReturnType<typeof metrics>; score: number }[] = [];
  const profiles = rotationProfiles(PLAN.pace).flatMap(profile => PLAN.trailingPct.map(trailingPct => ({ ...profile, trailingPct })));
  for (const profile of profiles) {
    const result = metrics(simulateRotation(markets, PLAN.from, PLAN.split, profile, PLAN.options));
    trials.push({ profile, result, score: result.annualPct - 2 * result.maxDrawdownPct });
  }
  const eligible = trials.filter(t => passes(t.result));
  // Диагностический прогон пограничного риска не считается прошедшим отбор:
  // прежний порог остаётся частью accepted и не меняется после просмотра контроля.
  const diagnosticCandidates = PLAN.diagnostic ? trials.filter(t => t.result.annualPct >= PLAN.targetAnnualPct
    && t.result.closed >= PLAN.minimumClosed && t.result.firstHalfPct > 0 && t.result.lastHalfPct > 0 && !t.result.halted) : [];
  const selected = [...(eligible.length ? eligible : diagnosticCandidates)].sort((a, b) => b.score - a.score)[0] ?? null;
  await writeFile(`${dir}/rotation-screen-v${PLAN.revision}.json`, JSON.stringify({ plan: PLAN, hashes, codeHash, trials, selected }, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ trials: trials.length, eligible: eligible.length,
    diagnostic: selected ? !passes(selected.result) : false, selected, best: [...trials].sort((a, b) => b.score - a.score)[0] }));
  if (!selected) return;
  const validation = simulateRotation(markets, PLAN.split, PLAN.to, selected.profile, PLAN.options);
  const stress = simulateRotation(markets, PLAN.split, PLAN.to, selected.profile, {
    ...PLAN.options, feePct: PLAN.options.feePct * 2, slippagePct: PLAN.options.slippagePct * 2,
  });
  const accepted = passes(selected.result) && passes(metrics(validation))
    && stress.pnlRub > 0 && stress.maxDrawdownPct <= PLAN.maxDrawdownPct;
  await writeFile(`${dir}/rotation-validation-v${PLAN.revision}.json`, JSON.stringify({ plan: PLAN, hashes, codeHash,
    selected, validation, stress, accepted }, null, 2), { flag: 'wx' });
  console.log(JSON.stringify({ validation: metrics(validation), stress: metrics(stress), accepted }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
