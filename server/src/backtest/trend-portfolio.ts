import type { MarketHistory } from './single-account.js';
import { validWindow } from '../trading/strategies/valid-window.js';

export interface PortfolioProfile {
  horizons: number[];
  targetVolPct: number;
  rebalanceDays: number;
  signalDelayDays?: number;
}
export interface PortfolioCosts { startRub: number; rubPerUsdt: number; feePct: number; slippagePct: number }
export interface PortfolioSchedule { from: number; profile: PortfolioProfile | null }
export const PORTFOLIO_COSTS: Readonly<PortfolioCosts> = Object.freeze({
  startRub: 3000, rubPerUsdt: 80.5573, feePct: 0.1, slippagePct: 0.02,
});
const HOUR = 3_600_000, DAY = HOUR * 24;

/** Создаёт ограниченные 12 профилей трёх горизонтов до просмотра результатов. */
export function portfolioProfiles(): PortfolioProfile[] {
  const profiles: PortfolioProfile[] = [];
  for (const horizons of [[7, 14, 30], [20, 60, 120], [60, 120, 200]]) {
    for (const targetVolPct of [20, 40]) for (const rebalanceDays of [1, 7]) {
      profiles.push({ horizons, targetVolPct, rebalanceDays });
    }
  }
  return profiles;
}

/** Рассчитывает вес тренда по завершённым суточным ценам перед открытием i.
 * Два из трёх горизонтов должны расти и быть выше своей средней. Прошлая
 * волатильность ограничивает общую экспозицию; будущие свечи не читаются.
 */
export function portfolioSignal(market: MarketHistory, i: number, profile: PortfolioProfile) {
  const price = market.candles[i - 1]!.close;
  let votes = 0, momentum = 0;
  for (const horizon of profile.horizons) {
    let sum = 0;
    for (let day = 0; day < horizon; day++) sum += market.candles[i - 1 - day * 24]!.close;
    const change = price / market.candles[i - 1 - horizon * 24]!.close - 1;
    if (change > 0 && price > sum / horizon) votes++;
    momentum += change / profile.horizons.length;
  }
  const returns = Array.from({ length: 20 }, (_, day) =>
    Math.log(market.candles[i - 1 - day * 24]!.close / market.candles[i - 1 - (day + 1) * 24]!.close));
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const volatility = Math.sqrt(returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / 19 * 365);
  return { eligible: votes >= 2, score: momentum / Math.max(volatility, 0.05), volatility };
}

/** Имитирует единый спотовый счёт с двумя сильнейшими трендами и резервом.
 * Вызывается исследовательским CLI. Ребалансировка на фиксированных датах UTC:
 * сначала продажи, затем покупки по уже доступному открытию, сигналы до него.
 * Целевой вес актива не выше 45%, сумма целевых весов не выше 90%.
 * Покупки сохраняют денежный резерв 10% капитала на момент решения, даже если
 * старый остаток нельзя продать из-за минимума биржи. Между решениями цены
 * меняют фактические доли; их совпадение с целями не гарантируется. Плеча нет.
 * Малые изменения ниже биржевого минимума пропускаются; это может оставить
 * остаточную позицию при нулевом целевом весе. Комиссии, шаг лота и
 * проскальзывание применяются к каждой частичной операции. Финальные позиции
 * остаются открытыми и учитываются по цене закрытия за вычетом стоимости выхода.
 * Просадка closeDrawdownPct использует только часовые закрытия.
 * conservativeDrawdownPct — верхний сценарий модели: одновременные часовые
 * максимумы всех удерживаемых активов считаются раньше одновременных минимумов.
 * Реальный порядок экстремумов неизвестен; эта оценка не является фактической
 * внутрисвечной просадкой. Экстремумы влияют только на отчёт, не на сделки.
 * schedule задаёт правила, выбранные внешним CLI на прошлой истории; null
 * означает целевые нулевые веса. Смена правил сохраняет деньги и позиции.
 */
export function simulateTrendPortfolio(markets: readonly MarketHistory[], from: number, to: number,
  profile: PortfolioProfile, costs: PortfolioCosts = PORTFOLIO_COSTS, schedule?: readonly PortfolioSchedule[]) {
  const delay = profile.signalDelayDays ?? 0;
  const warmup = (Math.max(20, ...profile.horizons) + delay) * 24 + 1;
  if (!markets.length || new Set(markets.map(m => m.symbol)).size !== markets.length
    || profile.horizons.length !== 3 || !profile.horizons.every(h => Number.isInteger(h) && h > 0)
    || !Number.isInteger(profile.rebalanceDays) || profile.rebalanceDays < 1
    || !Number.isInteger(delay) || delay < 0
    || ![from, to, profile.targetVolPct, ...Object.values(costs)].every(Number.isFinite)
    || profile.targetVolPct <= 0 || costs.startRub <= 0 || costs.rubPerUsdt <= 0
    || costs.feePct < 0 || costs.feePct >= 100 || costs.slippagePct < 0 || costs.slippagePct >= 100
    || from >= to || from % DAY || to % DAY) throw new Error('Неверный план портфеля');
  const clock = markets[0]!.candles;
  if (schedule && (!schedule.length || schedule[0]!.from !== from || schedule.some((entry, index) =>
    !Number.isFinite(entry.from) || entry.from % DAY || entry.from >= to
    || (index > 0 && entry.from <= schedule[index - 1]!.from)
    || (entry.profile && (!portfolioProfiles().some(p => JSON.stringify(p) === JSON.stringify(entry.profile))))))) {
    throw new Error('Некорректное расписание выбора профилей');
  }
  for (const market of markets) {
    if (!validWindow(market.candles, warmup) || market.candles.length !== clock.length
      || !Object.values(market.lot).every(Number.isFinite) || market.lot.minOrderAmt <= 0
      || market.lot.qtyStep <= 0 || market.lot.minOrderQty < 0
      || market.candles.some((c, i) => c.time !== clock[i]!.time
        || (i > 0 && c.time - clock[i - 1]!.time !== HOUR))) throw new Error(`Неверная история ${market.symbol}`);
  }
  const first = clock.findIndex(c => c.time === from);
  const final = clock.findIndex(c => c.time === to);
  const end = final < 0 ? clock.length : final;
  const requiredWarmup = schedule ? Math.max(warmup,
    ...schedule.map(s => s.profile ? Math.max(...s.profile.horizons) * 24 + 1 : 0)) : warmup;
  if (first < requiredWarmup || clock.at(-1)!.time + HOUR < to) throw new Error('Недостаточно истории');
  let cash = costs.startRub / costs.rubPerUsdt, fees = 0, skippedOrders = 0;
  const quantity = markets.map(() => 0);
  let closePeak = costs.startRub, conservativePeak = costs.startRub;
  let closeDrawdownPct = 0, conservativeDrawdownPct = 0;
  const operations: { time: number; symbol: string; side: 'buy' | 'sell'; quantity: number; price: number; feeRub: number }[] = [];
  const curve: { time: number; equityRub: number }[] = [];
  const exitFactor = (1 - costs.slippagePct / 100) * (1 - costs.feePct / 100);
  let scheduleIndex = 0;

  /** Оценивает общий доступный капитал при указанных ценах, включая выход. */
  function equity(prices: number[]): number {
    return (cash + quantity.reduce((sum, qty, j) => sum + qty * prices[j]! * exitFactor, 0)) * costs.rubPerUsdt;
  }

  for (let i = first; i < end; i++) {
    const time = clock[i]!.time;
    const opens = markets.map(m => m.candles[i]!.open);
    // Старые позиции могли достичь нового пика на открытии перед продажей;
    // последующая комиссия не должна стирать этот наблюдавшийся уровень.
    conservativePeak = Math.max(conservativePeak, equity(opens));
    while (schedule && scheduleIndex + 1 < schedule.length && schedule[scheduleIndex + 1]!.from <= time) scheduleIndex++;
    const active = schedule ? schedule[scheduleIndex]!.profile : profile;
    const scheduleChanged = schedule?.[scheduleIndex]?.from === time;
    if (scheduleChanged || time % ((active?.rebalanceDays ?? 1) * DAY) === 0) {
      const signals = active ? markets.map((market, j) => ({ j, ...portfolioSignal(market, i - (active.signalDelayDays ?? 0) * 24, active) }))
        .filter(s => s.eligible).sort((a, b) => b.score - a.score || a.j - b.j).slice(0, 2)
        : [];
      const weights = markets.map(() => 0);
      for (const signal of signals) weights[signal.j] = Math.min(0.45,
        active!.targetVolPct / 100 / Math.max(signal.volatility, 0.05) / 2);
      const capital = equity(opens) / costs.rubPerUsdt;
      // Продажи освобождают деньги до покупок; каждая сторона имеет собственный
      // шаг количества и минимум. Дельта веса ниже минимума не изображается сделкой.
      for (const side of ['sell', 'buy'] as const) for (let j = 0; j < markets.length; j++) {
        const market = markets[j]!, price = opens[j]!;
        const target = capital * weights[j]! / price;
        const delta = target - quantity[j]!;
        if ((side === 'buy' && delta <= 0) || (side === 'sell' && delta >= 0)) continue;
        const fill = price * (1 + (side === 'buy' ? 1 : -1) * costs.slippagePct / 100);
        // Непроданный из-за минимума остаток уже занимает часть бюджета риска;
        // новые целевые позиции не должны финансироваться из денежного резерва.
        const affordable = side === 'buy'
          ? Math.max(0, cash - capital * 0.1) / fill / (1 + costs.feePct / 100)
          : quantity[j]!;
        const qty = Math.floor(Math.min(Math.abs(delta), affordable) / market.lot.qtyStep + 1e-9) * market.lot.qtyStep;
        if (qty <= 0 || qty < market.lot.minOrderQty || qty * fill < market.lot.minOrderAmt) { skippedOrders++; continue; }
        const fee = qty * fill * costs.feePct / 100;
        const change = qty * fill;
        if (side === 'buy') { cash -= change + fee; quantity[j]! += qty; }
        else { cash += change - fee; quantity[j] = Math.max(0, quantity[j]! - qty); }
        if (cash < -1e-8) throw new Error('Нарушен бюджет счёта');
        cash = Math.max(0, cash); fees += fee;
        operations.push({ time, symbol: market.symbol, side, quantity: qty, price: fill, feeRub: fee * costs.rubPerUsdt });
      }
    }
    // Для верхнего сценария допускаем наиболее неблагоприятный порядок:
    // общий пик по максимумам часа, затем общий минимум в том же часу.
    conservativePeak = Math.max(conservativePeak,
      equity(markets.map(m => m.candles[i]!.high)));
    conservativeDrawdownPct = Math.max(conservativeDrawdownPct,
      (1 - equity(markets.map(m => m.candles[i]!.low)) / conservativePeak) * 100);
    const current = equity(markets.map(m => m.candles[i]!.close));
    closePeak = Math.max(closePeak, current);
    closeDrawdownPct = Math.max(closeDrawdownPct, (1 - current / closePeak) * 100);
    conservativeDrawdownPct = Math.max(conservativeDrawdownPct, closeDrawdownPct);
    curve.push({ time: time + HOUR, equityRub: current });
  }
  const endRub = curve.at(-1)!.equityRub;
  return { startRub: costs.startRub, endRub, pnlRub: endRub - costs.startRub,
    cagrPct: ((endRub / costs.startRub) ** (365 * DAY / (to - from)) - 1) * 100,
    closeDrawdownPct, conservativeDrawdownPct, feesRub: fees * costs.rubPerUsdt,
    cashRub: cash * costs.rubPerUsdt, skippedOrders, operations, curve,
    positions: markets.map((m, j) => ({ symbol: m.symbol, quantity: quantity[j]! })) };
}
