import type { Candle } from '../trading/types.js';
import type { LinearProfile } from './linear-trend.js';

/** Измеряет отклонение последнего завершённого часа от среднего окна.
 * Общий линейный симулятор использует его для входа на экстремуме и выхода
 * при пересечении нуля. Текущая свеча index в расчёт не входит.
 */
export function reversionZScore(candles: readonly Candle[], index: number, windowHours: number): number {
  const closes = candles.slice(index - windowHours, index).map(c => c.close);
  const mean = closes.reduce((sum, value) => sum + value, 0) / closes.length;
  const deviation = Math.sqrt(closes.reduce((sum, value) => sum + (value - mean) ** 2, 0) / closes.length);
  return deviation > 0 ? (closes.at(-1)! - mean) / deviation : 0;
}

/** Формирует единственную ограниченную сетку гипотезы возврата к средней. */
export function reversionProfiles(): LinearProfile[] {
  const result: LinearProfile[] = [];
  for (const windowHours of [24, 72, 168]) for (const zThreshold of [1.5, 2.5]) for (const stopPct of [3, 6]) {
    result.push({ mode: 'reversion', windowHours, zThreshold, stopPct, lookbackDays: 2, averageDays: 2 });
  }
  return result;
}
