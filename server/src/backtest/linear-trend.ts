import type { Candle } from '../trading/types.js';
import { validWindow } from '../trading/strategies/valid-window.js';
import { reversionZScore } from './linear-reversion.js';

export interface LinearHistory {
  symbol: string;
  candles: Candle[];
  markCandles: Candle[];
  funding: { time: number; rate: number }[];
  lot: { minOrderQty: number; qtyStep: number; minOrderAmt: number };
}
export interface LinearProfile { lookbackDays: number; averageDays: number; stopPct: number;
  mode?: 'reversion'; windowHours?: number; zThreshold?: number }
export interface LinearCosts { startRub: number; rubPerUsdt: number; feePct: number; slippagePct: number;
  expectedFundingIntervalHours: number }
export const LINEAR_COSTS: Readonly<LinearCosts> = Object.freeze({ startRub: 3000, rubPerUsdt: 80.5573,
  feePct: 0.055, slippagePct: 0.02, expectedFundingIntervalHours: 8 });
const HOUR = 3_600_000, DAY = 24 * HOUR;

/** Возвращает ограниченные 12 профилей; CLI сохраняет их до просмотра результатов. */
export function linearProfiles(): LinearProfile[] {
  const result: LinearProfile[] = [];
  for (const lookbackDays of [7, 14, 30]) for (const averageDays of [20, 60]) for (const stopPct of [3, 6]) {
    result.push({ lookbackDays, averageDays, stopPct });
  }
  return result;
}

/** Ранжирует направление по прошлым суточным закрытиям, нормируя импульс
 * на наблюдавшееся стандартное отклонение дневных доходностей. Текущее
 * открытие и последующие цены в сигнале не участвуют. Для режима reversion
 * вместо импульса вызывает reversionZScore по заданному часовому окну.
 */
export function linearSignal(market: LinearHistory, index: number, profile: LinearProfile) {
  if (profile.mode === 'reversion') {
    const z = reversionZScore(market.candles, index, profile.windowHours!);
    const direction = z <= -profile.zThreshold! ? 1 : z >= profile.zThreshold! ? -1 : 0;
    return direction ? { direction: direction as 1 | -1, score: Math.abs(z) } : null;
  }
  const last = market.candles[index - 1]!.close;
  const previous = market.candles[index - 1 - 24 * profile.lookbackDays]!.close;
  const momentum = last / previous - 1;
  let sum = 0;
  for (let day = 0; day < profile.averageDays; day++) sum += market.candles[index - 1 - day * 24]!.close;
  const average = sum / profile.averageDays;
  const direction = momentum > 0 && last > average ? 1 : momentum < 0 && last < average ? -1 : 0;
  if (!direction) return null;
  const returns: number[] = [];
  for (let day = 0; day < profile.lookbackDays; day++) {
    returns.push(market.candles[index - 1 - day * 24]!.close / market.candles[index - 1 - (day + 1) * 24]!.close - 1);
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const deviation = Math.sqrt(returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / returns.length);
  return { direction: direction as 1 | -1, score: Math.abs(momentum) / Math.max(deviation, 0.001) };
}

/** Имитирует один обеспеченный счёт линейных USDT-контрактов без увеличения
 * валовой позиции сверх 50% капитала при входе. Фактическая ставка финансирования
 * применяется на её временной границе к уже удерживаемой позиции до новых сделок.
 * Трендовое направление/актив выбирается раз в сутки. Режим reversion использует
 * прошлое отклонение от средней каждые четыре часа и закрывается при возврате
 * к ней; стоп обоих режимов проверяется на часовом открытии.
 * Стоимость включает закрывающие издержки; просадка учитывает неблагоприятный
 * экстремум mark-свечи. При пробитии условной поддерживающей маржи 5% номинала
 * выполняется консервативное закрытие и ставится флаг ликвидации. Это модель
 * полностью обеспеченного cross-счёта, не точная формула ликвидации биржи.
 * Возвращает полный путь, сделки, финансирование и флаги для отдельного CLI.
 */
export function simulateLinearTrend(markets: readonly LinearHistory[], from: number, to: number,
  profile: LinearProfile, costs: LinearCosts = LINEAR_COSTS) {
  if (!markets.length || new Set(markets.map(m => m.symbol)).size !== markets.length
    || ![from, to, profile.lookbackDays, profile.averageDays, profile.stopPct, ...Object.values(costs)].every(Number.isFinite)
    || from >= to || from % HOUR || to % HOUR || costs.startRub <= 0 || costs.rubPerUsdt <= 0
    || costs.feePct < 0 || costs.feePct >= 100 || costs.slippagePct < 0 || costs.slippagePct >= 100
    || profile.stopPct <= 0 || profile.stopPct >= 100
    || !Number.isInteger(costs.expectedFundingIntervalHours) || costs.expectedFundingIntervalHours < 1
    || (profile.mode !== undefined && profile.mode !== 'reversion')
    || (profile.mode === 'reversion' && (!Number.isInteger(profile.windowHours) || profile.windowHours! < 2
      || !Number.isFinite(profile.zThreshold) || profile.zThreshold! <= 0))
    || ![profile.lookbackDays, profile.averageDays].every(v => Number.isInteger(v) && v >= 2)) {
    throw new Error('Неверный план линейного исследования');
  }
  const clock = markets[0]!.candles;
  for (const market of markets) {
    if (!validWindow(market.candles, 2) || !validWindow(market.markCandles, 2)
      || market.candles.length !== clock.length || market.markCandles.length !== clock.length
      || !Object.values(market.lot).every(Number.isFinite)
      || market.lot.qtyStep <= 0 || market.lot.minOrderQty <= 0 || market.lot.minOrderAmt <= 0
      || market.candles.some((c, i) => c.time !== clock[i]!.time || c.time !== market.markCandles[i]!.time
        || (i > 0 && c.time - clock[i - 1]!.time !== HOUR))
      // План задаёт подтверждённую периодичность своего архива. Пропуск ставки
      // нельзя молча превратить в нулевое финансирование; иной режим требует
      // явно другого интервала, а не общего предположения о всех контрактах.
      || market.funding.length < 2 || market.funding[0]!.time > from || market.funding.at(-1)!.time < to
      || market.funding.some((f, i) => ![f.time, f.rate].every(Number.isFinite) || f.time % (costs.expectedFundingIntervalHours * HOUR)
        || Math.abs(f.rate) >= 1 || (i > 0 && f.time - market.funding[i - 1]!.time !== costs.expectedFundingIntervalHours * HOUR))) {
      throw new Error(`Некорректная история линейного контракта ${market.symbol}`);
    }
  }
  const first = clock.findIndex(c => c.time >= from), last = clock.findIndex(c => c.time >= to);
  const end = last < 0 ? clock.length : last;
  if (first < Math.max(profile.lookbackDays * 24, profile.averageDays * 24, profile.windowHours ?? 0) + 1
    || clock.at(-1)!.time + HOUR < to || end <= first) throw new Error('Недостаточно истории или прогрева');
  const fundingMaps = new Map(markets.map(m => [m.symbol, new Map(m.funding.map(f => [f.time, f.rate]))]));
  let cash = costs.startRub / costs.rubPerUsdt, peak = cash, maxDrawdownPct = 0;
  let fees = 0, fundingNet = 0, liquidated = false;
  let open: { market: LinearHistory; direction: 1 | -1; quantity: number; entryFill: number;
    entryTime: number; entryFee: number; funding: number } | null = null;
  const trades: { symbol: string; direction: number; quantity: number; entryTime: number; exitTime: number;
    entryFill: number; exitFill: number; feesRub: number; fundingRub: number; pnlRub: number; reason: string }[] = [];
  const fundingEvents: { time: number; symbol: string; rate: number; markPrice: number; amountRub: number }[] = [];
  const entries: { time: number; symbol: string; direction: number; quantity: number; fill: number; notionalRub: number; walletBeforeRub: number }[] = [];
  const curve: { time: number; equityRub: number }[] = [];

  /** Оценивает закрытие с неблагоприятным проскальзыванием и комиссией. */
  function equity(price: number): number {
    if (!open) return cash;
    const exitFill = price * (1 - open.direction * costs.slippagePct / 100);
    return cash + open.direction * open.quantity * (exitFill - open.entryFill)
      - open.quantity * exitFill * costs.feePct / 100;
  }
  /** Обновляет общую просадку без обнуления после отдельных сделок. */
  function mark(value: number): void {
    peak = Math.max(peak, value);
    maxDrawdownPct = Math.max(maxDrawdownPct, (1 - value / peak) * 100);
  }
  /** Закрывает контракт и переносит реализованный результат в общий кошелёк. */
  function close(price: number, time: number, reason: string): void {
    if (!open) return;
    const exitFill = price * (1 - open.direction * costs.slippagePct / 100);
    const fee = open.quantity * exitFill * costs.feePct / 100;
    const gross = open.direction * open.quantity * (exitFill - open.entryFill);
    cash += gross - fee; fees += fee;
    trades.push({ symbol: open.market.symbol, direction: open.direction, quantity: open.quantity,
      entryTime: open.entryTime, exitTime: time, entryFill: open.entryFill, exitFill,
      feesRub: (open.entryFee + fee) * costs.rubPerUsdt, fundingRub: open.funding * costs.rubPerUsdt,
      pnlRub: (gross - open.entryFee - fee + open.funding) * costs.rubPerUsdt, reason });
    open = null; mark(cash);
  }

  for (let i = first; i < end; i++) {
    const time = clock[i]!.time;
    let stopped = false;
    if (open) {
      const rate = fundingMaps.get(open.market.symbol)!.get(time);
      if (rate !== undefined) {
        const markPrice = open.market.markCandles[i]!.open;
        const amount = -open.direction * open.quantity * markPrice * rate;
        cash += amount; fundingNet += amount; open.funding += amount;
        fundingEvents.push({ time, symbol: open.market.symbol, rate, markPrice, amountRub: amount * costs.rubPerUsdt });
      }
      const price = open.market.candles[i]!.open;
      const markOpen = open.market.markCandles[i]!.open;
      const openEquity = equity(markOpen);
      mark(openEquity);
      if (openEquity <= open.quantity * markOpen * 0.05) {
        liquidated = true; stopped = true;
        close(open.direction === 1 ? Math.min(price, markOpen) : Math.max(price, markOpen), time, 'assumed-liquidation');
      } else if (open.direction * (price / open.entryFill - 1) <= -profile.stopPct / 100) {
        close(price, time, 'stop'); stopped = true;
      }
    }
    if (!stopped && !liquidated && time % (profile.mode === 'reversion' ? 4 * HOUR : DAY) === 0) {
      if (open && profile.mode === 'reversion') {
        const z = reversionZScore(open.market.candles, i, profile.windowHours!);
        if (open.direction * z >= 0) close(open.market.candles[i]!.open, time, 'mean-cross');
      }
      const ranked = markets.map(market => ({ market, signal: linearSignal(market, i, profile) }))
        .filter((x): x is { market: LinearHistory; signal: { direction: 1 | -1; score: number } } => x.signal !== null)
        .sort((a, b) => b.signal.score - a.signal.score || a.market.symbol.localeCompare(b.market.symbol));
      const leader = ranked[0];
      if (open && profile.mode !== 'reversion'
        && (!leader || leader.market.symbol !== open.market.symbol || leader.signal.direction !== open.direction)) {
        close(open.market.candles[i]!.open, time, 'signal');
      }
      if (!open && leader && cash > 0) {
        const { market, signal } = leader;
        const fill = market.candles[i]!.open * (1 + signal.direction * costs.slippagePct / 100);
        const quantity = Math.floor(cash * 0.5 / fill / market.lot.qtyStep + 1e-10) * market.lot.qtyStep;
        const notional = quantity * fill;
        if (quantity >= market.lot.minOrderQty && notional >= market.lot.minOrderAmt) {
          const entryFee = notional * costs.feePct / 100;
          entries.push({ time, symbol: market.symbol, direction: signal.direction, quantity, fill,
            notionalRub: notional * costs.rubPerUsdt, walletBeforeRub: cash * costs.rubPerUsdt });
          cash -= entryFee; fees += entryFee;
          open = { market, direction: signal.direction, quantity, entryFill: fill, entryTime: time, entryFee, funding: 0 };
        }
      }
    }
    if (open) {
      const adverse = open.direction === 1 ? open.market.markCandles[i]!.low : open.market.markCandles[i]!.high;
      const adverseEquity = equity(adverse); mark(adverseEquity);
      if (adverseEquity <= open.quantity * adverse * 0.05) {
        liquidated = true;
        const candle = open.market.candles[i]!;
        const worstPrice = open.direction === 1 ? Math.min(candle.low, adverse) : Math.max(candle.high, adverse);
        close(worstPrice, time + HOUR, 'assumed-liquidation');
      }
    }
    const value = open ? equity(open.market.markCandles[i]!.close) : cash;
    mark(value); curve.push({ time: time + HOUR, equityRub: value * costs.rubPerUsdt });
  }
  if (open) close(open.market.candles[end - 1]!.close, to - 1, 'end-before-funding-boundary');
  curve[curve.length - 1] = { time: to, equityRub: cash * costs.rubPerUsdt };
  return { startRub: costs.startRub, endRub: cash * costs.rubPerUsdt, pnlRub: cash * costs.rubPerUsdt - costs.startRub,
    cagrPct: cash > 0 ? (Math.pow(cash * costs.rubPerUsdt / costs.startRub, 365 * DAY / (to - from)) - 1) * 100 : -100,
    maxDrawdownPct, feesRub: fees * costs.rubPerUsdt, fundingRub: fundingNet * costs.rubPerUsdt,
    liquidated, trades, entries, fundingEvents, curve };
}
