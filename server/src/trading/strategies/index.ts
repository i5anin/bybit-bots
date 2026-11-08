import type { StrategyFactory } from '../types.js';
import { longTermHolder, mediumHolder, patientHolder, quickHolder } from './dca-holder.js';
import { adaptiveRegime } from './adaptive-regime.js';
import { emaCrossover, smaCrossover } from './crossovers.js';
import { bollingerBands, macd, meanReversion, rsi, stochastic } from './oscillators.js';
import { grid, martingaleLite } from './stateful.js';
import { donchianBreakout, emaRibbon } from './trend.js';

// Аудит 01.11.2026: три кандидата с потенциалом, не гарантия прибыли.
// Архивные реализации остаются доступны для воспроизводимых исследований.
export const ACTIVE_STRATEGIES: readonly StrategyFactory[] = [rsi, donchianBreakout, emaRibbon];

export const RESEARCH_STRATEGIES: readonly StrategyFactory[] = [
  smaCrossover,
  emaCrossover,
  rsi,
  macd,
  bollingerBands,
  stochastic,
  donchianBreakout,
  meanReversion,
  emaRibbon,
  martingaleLite,
  adaptiveRegime,
  quickHolder,
  mediumHolder,
  patientHolder,
  longTermHolder,
];

export const ALL_STRATEGIES: readonly StrategyFactory[] = [...RESEARCH_STRATEGIES, grid];
