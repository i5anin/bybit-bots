import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { combinationProfiles, prepareResearchMarket, RESEARCH_COSTS, simulateCombination,
  type CombinationProfile, type CombinationResult, type ResearchMode } from './combination-research.js';
import type { Candle, LotRules } from '../trading/types.js';

const PLAN = {
  revision: '5', signalHours: 4, dataset: 'data-early', targetAnnualPct: 30, maxDrawdownPct: 15, minClosedTrades: 20,
  developmentFrom: Date.parse('2022-01-01T00:00:00Z'),
  developmentTo: Date.parse('2022-07-01T00:00:00Z'),
  validationTo: Date.parse('2023-01-01T00:00:00Z'),
  modes: ['range', 'regime'] as ResearchMode[],
  options: RESEARCH_COSTS,
};
type Metrics = Omit<CombinationResult, 'trades' | 'curve'> & { closed: number };
interface Trial { profile: CombinationProfile; result: Metrics; score: number }

/** Убирает тяжёлые ряды из таблицы попыток, сохраняя все показатели отбора. */
function metrics(result: CombinationResult): Metrics {
  const { curve, trades, ...rest } = result;
  return { ...rest, closed: trades.length };
}

/** Проверяет заранее заданные критерии, одинаковые для разработки и проверки. */
export function researchChecks(result: Metrics): Record<string, boolean> {
  return { targetAnnualPct: result.annualPct >= PLAN.targetAnnualPct,
    drawdown: result.maxDrawdownPct <= PLAN.maxDrawdownPct,
    activity: result.closed >= PLAN.minClosedTrades,
    firstHalf: result.firstHalfPct > 0, lastHalf: result.lastHalfPct > 0, notHalted: !result.halted };
}

/** Сохраняет самостоятельный результат новой итерации; прежние версии не перезаписываются. */
async function saveNew(file: string, value: unknown): Promise<void> {
  await writeFile(file, JSON.stringify(value, null, 2), { flag: 'wx' });
}

/** Последовательно оценивает семейства из PLAN.modes только на участке разработки.
 * Режим --screen сохраняет все попытки и одного выбранного кандидата.
 * --validate отдельно проверяет только этот профиль и удвоенные издержки;
 * контрольные результаты запрещено использовать для повторного выбора.
 * Команды из корня: node --import tsx server/src/backtest/combination-research-cli.ts --screen / --validate.
 */
export async function main(): Promise<void> {
  const root = new URL('../../../', import.meta.url);
  const dir = fileURLToPath(new URL('builds/research-30/', root));
  await mkdir(dir, { recursive: true });
  const screenPath = `${dir}/screen-v${PLAN.revision}.json`;
  const validationPath = `${dir}/validation-v${PLAN.revision}.json`;
  const validate = process.argv.includes('--validate');
  if (!validate && !process.argv.includes('--screen')) throw new Error('Укажите --screen или --validate');
  const outputPath = validate ? validationPath : screenPath;
  try { await access(outputPath); throw new Error(`Результат уже записан: ${outputPath}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const dataHashes: Record<string, string> = {};
  const markets = [];
  for (const symbol of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'DOGEUSDT']) {
    const text = await readFile(`${dir}/${PLAN.dataset}/${symbol}.json`, 'utf8');
    dataHashes[symbol] = createHash('sha256').update(text).digest('hex');
    const source = JSON.parse(text) as { lot: LotRules; candles: Candle[] };
    markets.push(prepareResearchMarket(symbol, source.lot, source.candles, PLAN.signalHours));
  }
  const codeSource = await readFile(new URL('./combination-research.ts', import.meta.url), 'utf8');
  const codeHash = createHash('sha256').update(codeSource).digest('hex');
  if (!validate) {
    const trials: Trial[] = [];
    for (const mode of PLAN.modes) {
      const family: Trial[] = [];
      for (const profile of combinationProfiles(mode)) {
        const result = metrics(simulateCombination(markets, PLAN.developmentFrom, PLAN.developmentTo, profile, PLAN.options));
        family.push({ profile, result, score: result.annualPct - 2 * result.maxDrawdownPct });
      }
      await saveNew(`${dir}/family-${mode}-v${PLAN.revision}.json`, { plan: PLAN, codeHash, codeSource, dataHashes, trials: family });
      trials.push(...family);
      const best = [...family].sort((a, b) => b.score - a.score)[0]!;
      console.log(JSON.stringify({ mode, evaluated: family.length, best: best.profile, metrics: best.result }));
    }
    const eligible = trials.filter(t => Object.values(researchChecks(t.result)).every(Boolean));
    const selected = eligible.sort((a, b) => b.score - a.score)[0] ?? null;
    await saveNew(screenPath, { plan: PLAN, codeHash, codeSource, dataHashes, trials, selected });
    console.log(JSON.stringify({ phase: 'development', evaluated: trials.length, eligible: eligible.length, selected }));
  } else {
    const screen = JSON.parse(await readFile(screenPath, 'utf8')) as {
      codeHash: string; dataHashes: Record<string, string>; plan: typeof PLAN; selected: Trial | null;
    };
    if (screen.codeHash !== codeHash || JSON.stringify(screen.dataHashes) !== JSON.stringify(dataHashes)
      || JSON.stringify(screen.plan) !== JSON.stringify(PLAN)) throw new Error('Код, план или данные изменены после отбора');
    if (!screen.selected) throw new Error('На разработке нет подходящего кандидата; контрольный период не открыт');
    const profile = screen.selected.profile;
    const validation = simulateCombination(markets, PLAN.developmentTo, PLAN.validationTo, profile, PLAN.options);
    const stress = simulateCombination(markets, PLAN.developmentTo, PLAN.validationTo, profile, {
      ...PLAN.options, feePct: PLAN.options.feePct * 2, slippagePct: PLAN.options.slippagePct * 2,
    });
    const checks = researchChecks(metrics(validation));
    const accepted = Object.values(checks).every(Boolean) && stress.pnlRub > 0 && stress.maxDrawdownPct <= PLAN.maxDrawdownPct;
    await saveNew(validationPath, { plan: PLAN, codeHash, codeSource, dataHashes, profile,
      development: screen.selected.result, validation, stress, checks, accepted,
      limitations: ['Текущие лоты применены к историческим данным.',
        'Курс RUB/USDT фиксирован; валютная переоценка не моделируется.',
        'Исполнение на следующем открытии; внутрисвечные стопы и ликвидность не моделируются.',
        'Контроль уже использован после этого запуска и не может считаться новым для последующих исправлений.'] });
    console.log(JSON.stringify({ phase: 'validation', profile, result: metrics(validation), stress: metrics(stress), checks, accepted }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
