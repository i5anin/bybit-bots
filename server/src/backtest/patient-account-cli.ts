import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PATIENT_PLAN, simulatePatientAccount } from './patient-account.js';
import type { MarketHistory } from './single-account.js';

/** Сохраняет правила до расчёта и проверяет один профиль без отбора победителя.
 * Использует имеющийся архив четырёх пар. Полный счёт непрерывен, годовые
 * испытания имеют отдельные старты и не складываются. Файлы не перезаписывает.
 */
export async function main(): Promise<void> {
  const directory = fileURLToPath(new URL('../../../builds/research-30/', import.meta.url));
  const symbols = ['XRPUSDT', 'ADAUSDT', 'LTCUSDT', 'BCHUSDT'];
  const periods = [
    { label: 'continuous', from: '2023-01-01', to: '2026-11-02' },
    { label: '2023', from: '2023-01-01', to: '2024-01-01' },
    { label: '2024', from: '2024-01-01', to: '2025-01-01' },
    { label: '2025', from: '2025-01-01', to: '2026-01-01' },
    { label: '2026-partial', from: '2026-01-01', to: '2026-11-02' },
  ];
  const hashes: Record<string, string> = {};
  const markets: MarketHistory[] = [];
  for (const symbol of symbols) {
    const raw = await readFile(`${directory}/rotation-extended/${symbol}.json`, 'utf8');
    hashes[symbol] = createHash('sha256').update(raw).digest('hex');
    const market = JSON.parse(raw) as MarketHistory;
    if (market.symbol !== symbol) throw new Error('Неверная пара в архиве');
    markets.push(market);
  }
  const code = await readFile(new URL('./patient-account.ts', import.meta.url), 'utf8');
  const plan = { date: '2026-11-07', symbols, options: PATIENT_PLAN, periods, hashes, code,
    limitation: 'Известные архивные цены, не новый независимый контроль; текущие лоты и фиксированный курс.' };
  await writeFile(`${directory}/patient-10000-plan-v1.json`, JSON.stringify(plan, null, 2), { flag: 'wx' });
  const results = periods.map(period => ({ ...period, result: simulatePatientAccount(markets,
    Date.parse(`${period.from}T00:00:00Z`), Date.parse(`${period.to}T00:00:00Z`)) }));
  const continuous = results[0]!;
  const stress = simulatePatientAccount(markets, Date.parse(`${continuous.from}T00:00:00Z`),
    Date.parse(`${continuous.to}T00:00:00Z`), { ...PATIENT_PLAN, feePct: 0.2, slippagePct: 0.04 });
  await writeFile(`${directory}/patient-10000-results-v1.json`, JSON.stringify({ plan, results, stress }, null, 2), { flag: 'wx' });
  for (const { label, result } of [...results, { label: 'continuous-double-costs', result: stress }]) {
    const { curve, operations, ...metrics } = result;
    console.log(JSON.stringify({ label, ...metrics }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main();
