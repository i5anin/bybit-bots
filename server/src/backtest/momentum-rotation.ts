import { Ledger } from '../trading/ledger.js';
import { validWindow } from '../trading/strategies/valid-window.js';
import type { MarketHistory } from './single-account.js';
import { RESEARCH_COSTS, type CombinationResult, type ResearchOptions, type ResearchTrade } from './combination-research.js';

export interface RotationProfile {
  lookbackDays: number;
  averageDays: number;
  rebalanceDays: number;
  stopPct: number;
  trailingPct?: number;
}
export interface RotationOptions extends ResearchOptions {
  restartAfterDays?: number;
}
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Формирует ограниченную сетку из 36 заранее заданных профилей ротации.
 * pace меняет общий горизонт гипотезы, а не отдельные сделки: slow проверяет
 * месячный импульс, fast — недельный. CLI фиксирует семейство до контроля.
 */
export function rotationProfiles(pace: 'slow' | 'fast' = 'slow'): RotationProfile[] {
  const result: RotationProfile[] = [];
  for (const lookbackDays of pace === 'fast' ? [3, 7, 14] : [20, 60, 120]) {
    for (const averageDays of pace === 'fast' ? [10, 20] : [50, 100]) {
      for (const rebalanceDays of pace === 'fast' ? [1, 3, 7] : [7, 14, 28]) {
        for (const stopPct of pace === 'fast' ? [3, 6] : [0, 10]) {
      result.push({ lookbackDays, averageDays, rebalanceDays, stopPct });
        }
      }
    }
  }
  return result;
}

/** Рассчитывает относительный импульс и абсолютный фильтр только по прошлым
 * суточным закрытиям. simulateRotation вызывает на фиксированных датах
 * ребалансировки; сегодняшнее открытие не участвует в выборе победителя.
 */
export function rotationScore(market: MarketHistory, index: number, profile: RotationProfile): number | null {
  const price = market.candles[index - 1]!.close;
  const old = market.candles[index - 1 - profile.lookbackDays * 24]!.close;
  let sum = 0;
  for (let day = 0; day < profile.averageDays; day++) sum += market.candles[index - 1 - day * 24]!.close;
  const momentum = (price / old - 1) * 100;
  return momentum > 0 && price > sum / profile.averageDays ? momentum : null;
}

/** Проверяет ротацию на одном счёте: доля 50% капитала в лидере, остаток в USDT.
 * В отличие от предыдущего минимального фиксированного лота размер позиции
 * изменяется вместе со счётом, но биржевой минимум не отменяется. Плеча нет.
 * Выбор/смена лидера только каждые 7/14/28 суток от фиксированной эпохи UTC,
 * с запасом 5 п.п. импульса для смены. Защита позиции и всего счёта проверяется
 * ежечасно по доступному открытию. По умолчанию после общей просадки входы
 * запрещены до конца периода; restartAfterDays задаёт отдельную гипотезу паузы.
 * При возобновлении обнуляется только локальный риск-бюджет. Общий капитал,
 * комиссии и максимальная просадка относительно прежнего пика не сбрасываются.
 * trailingPct защищает прибыль позиции относительно уже наблюдавшихся закрытий,
 * исполнение остаётся на следующем доступном открытии, без знания будущего максимума.
 * Применяет реальные Ledger, комиссии обеих сторон, финальное закрытие;
 * возвращает сделки и ряд общей стоимости для последующего отчёта.
 */
export function simulateRotation(markets: readonly MarketHistory[], from: number, to: number,
  profile: RotationProfile, options: RotationOptions = RESEARCH_COSTS): CombinationResult {
  const numbers = [from, to, ...Object.values(profile), ...Object.values(options)];
  if (!markets.length || !numbers.every(Number.isFinite) || from >= to || from % HOUR || to % HOUR
    || ![profile.lookbackDays, profile.averageDays, profile.rebalanceDays].every(v => Number.isInteger(v) && v > 0)
    || profile.stopPct < 0 || profile.stopPct >= 100
    || (profile.trailingPct !== undefined && (profile.trailingPct < 0 || profile.trailingPct >= 100))
    || options.startRub <= 0 || options.rubPerUsdt <= 0
    || options.feePct < 0 || options.slippagePct < 0 || options.accountDrawdownPct <= 0 || options.accountDrawdownPct > 100
    || (options.restartAfterDays !== undefined && (!Number.isInteger(options.restartAfterDays) || options.restartAfterDays < 1))) {
    throw new Error('Неверный план ротации');
  }
  const clock = markets[0]!.candles;
  for (const m of markets) {
    if (!validWindow(m.candles, 2) || m.candles.length !== clock.length
      || !Object.values(m.lot).every(Number.isFinite) || m.lot.minOrderAmt <= 0 || m.lot.qtyStep <= 0
      || m.lot.minOrderQty < 0
      || m.candles.some((c, i) => c.time !== clock[i]!.time || (i > 0 && c.time - m.candles[i - 1]!.time !== HOUR))) {
      throw new Error(`Некорректная история или лот ${m.symbol}`);
    }
  }
  const first = clock.findIndex(c => c.time >= from);
  const last = clock.findIndex(c => c.time >= to);
  const end = last < 0 ? clock.length : last;
  if (first < Math.max(profile.lookbackDays, profile.averageDays) * 24 + 1
    || clock.at(-1)!.time + HOUR < to || end <= first) throw new Error('Недостаточно прогрева или истории');
  let cash = options.startRub / options.rubPerUsdt;
  let peak = cash, maxDrawdownPct = 0, half = cash;
  let riskPeak = cash;
  let halted = false;
  let pauseUntil = Infinity;
  let open: { market: MarketHistory; ledger: Ledger; entryTime: number; entryPrice: number;
    peakPrice: number; quantity: number } | null = null;
  const trades: ResearchTrade[] = [];
  const curve: CombinationResult['curve'] = [];

  /** Фиксирует обе комиссии текущего круга и возвращает весь остаток общему счёту. */
  function close(price: number, time: number, reason: string): void {
    if (!open) return;
    const trade = open.ledger.sell(price)!;
    cash = open.ledger.cash;
    trades.push({ symbol: open.market.symbol, entryTime: open.entryTime, exitTime: time,
      entryPrice: open.entryPrice, exitPrice: price, quantity: open.quantity,
      feesRub: open.ledger.feesPaid * options.rubPerUsdt, pnlRub: trade.pnlUsdt! * options.rubPerUsdt, reason });
    open = null;
  }

  /** Учитывает просадку переданной оценки счёта вместе со свободными деньгами.
   * Открытая позиция оценивается по рыночной цене без будущих издержек выхода;
   * фактическая комиссия продажи входит в оценку после закрытия позиции.
   */
  function mark(equity: number): void {
    peak = Math.max(peak, equity);
    riskPeak = Math.max(riskPeak, equity);
    maxDrawdownPct = Math.max(maxDrawdownPct, (1 - equity / peak) * 100);
  }

  /** Включает однократный карантин: ожидание не должно сдвигаться на каждом тике. */
  function pause(time: number): void {
    if (halted) return;
    halted = true;
    pauseUntil = options.restartAfterDays ? time + options.restartAfterDays * DAY : Infinity;
  }

  for (let i = first; i < end; i++) {
    const time = clock[i]!.time;
    if (halted && time >= pauseUntil) { halted = false; riskPeak = cash; }
    let stopped = false;
    if (open) {
      const price = open.market.candles[i]!.open;
      open.ledger.mark(price); mark(open.ledger.equity);
      if (open.ledger.equity <= riskPeak * (1 - options.accountDrawdownPct / 100)) {
        pause(time); stopped = true; close(price, time, 'account-stop');
      } else if (profile.stopPct > 0 && price <= open.ledger.entryPrice * (1 - profile.stopPct / 100)) {
        stopped = true; close(price, time, 'stop');
      } else if (profile.trailingPct && price <= open.peakPrice * (1 - profile.trailingPct / 100)) {
        stopped = true; close(price, time, 'trailing');
      }
    }
    if (!halted && !stopped && time % (profile.rebalanceDays * DAY) === 0) {
      const ranked = markets.map(market => ({ market, score: rotationScore(market, i, profile) }))
        .filter((x): x is { market: MarketHistory; score: number } => x.score !== null)
        .sort((a, b) => b.score - a.score || a.market.symbol.localeCompare(b.market.symbol));
      let leader = ranked[0]?.market ?? null;
      if (open && leader && leader.symbol !== open.market.symbol) {
        const current = ranked.find(r => r.market.symbol === open!.market.symbol);
        if (current && ranked[0]!.score <= current.score + 5) leader = open.market;
      }
      if (open && leader?.symbol !== open.market.symbol) close(open.market.candles[i]!.open, time, 'rebalance');
      if (!open) mark(cash);
      if (!open && cash <= riskPeak * (1 - options.accountDrawdownPct / 100)) pause(time);
      if (!open && leader && !halted) {
        const price: number = leader.candles[i]!.open;
        const ledger: Ledger = new Ledger(cash, { feePct: options.feePct, slippagePct: options.slippagePct,
          lot: leader.lot, orderPct: 50, orderUsdt: 0, enforceMinOrder: true });
        if (ledger.buy(price)) open = { market: leader, ledger, entryTime: time, entryPrice: price,
          peakPrice: ledger.entryPrice, quantity: ledger.position };
      }
    }
    if (open) {
      const price = open.market.candles[i]!.close;
      open.ledger.mark(price);
      open.peakPrice = Math.max(open.peakPrice, price);
    }
    const equity = open ? open.ledger.equity : cash;
    mark(equity);
    if (!open && equity <= riskPeak * (1 - options.accountDrawdownPct / 100)) pause(time);
    if (time + HOUR <= from + (to - from) / 2) half = equity;
    curve.push({ time: time + HOUR, equityRub: equity * options.rubPerUsdt });
  }
  if (open) close(open.market.candles[end - 1]!.close, to, 'end');
  mark(cash);
  const endRub = cash * options.rubPerUsdt, pnlRub = endRub - options.startRub;
  curve[curve.length - 1] = { time: to, equityRub: endRub };
  return { endRub, pnlRub, annualPct: pnlRub / options.startRub * 100 * 365 * DAY / (to - from),
    maxDrawdownPct, firstHalfPct: (half * options.rubPerUsdt / options.startRub - 1) * 100,
    lastHalfPct: (cash / half - 1) * 100, halted, feesRub: trades.reduce((sum, t) => sum + t.feesRub, 0), trades, curve };
}
