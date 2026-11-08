import { ema, rsi, sma, stdDev } from '../trading/indicators.js';
import { Ledger, lotQty } from '../trading/ledger.js';
import type { Candle, LotRules } from '../trading/types.js';
import { validWindow } from '../trading/strategies/valid-window.js';

export type ResearchMode = 'rebound' | 'breakout' | 'pullback' | 'hybrid' | 'consensus' | 'range' | 'regime';
export interface CombinationProfile {
  mode: ResearchMode;
  stopPct: number;
  trailingPct: number;
  takePct: number;
  maxHoldHours: number;
}
export interface ResearchOptions {
  startRub: number;
  rubPerUsdt: number;
  feePct: number;
  slippagePct: number;
  accountDrawdownPct: number;
}
export const RESEARCH_COSTS: ResearchOptions = {
  startRub: 1000, rubPerUsdt: 80.5573, feePct: 0.1, slippagePct: 0.02, accountDrawdownPct: 15,
};
export interface Feature {
  buy: Record<ResearchMode, boolean>;
  sell: Record<ResearchMode, boolean>;
  momentumPct: number;
}
export interface ResearchMarket {
  symbol: string;
  lot: LotRules;
  candles: Candle[];
  features: (Feature | null)[];
}
export interface ResearchTrade {
  symbol: string;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  feesRub: number;
  pnlRub: number;
  reason: string;
}
export interface CombinationResult {
  endRub: number;
  pnlRub: number;
  annualPct: number;
  maxDrawdownPct: number;
  feesRub: number;
  firstHalfPct: number;
  lastHalfPct: number;
  halted: boolean;
  trades: ResearchTrade[];
  curve: { time: number; equityRub: number }[];
}
const HOUR = 3_600_000;
const WARMUP = 240;

/** Подготавливает признаки закрытых свечей для семейств гипотез исследования.
 * CLI вызывает один раз на пару. Для i используются исключительно свечи <=i;
 * simulateCombination принимает решения на открытии i+1 по этим признакам.
 * signalHours объединяет только полностью закрытые часовые блоки. Сигнал
 * доступен один раз на закрытие блока, без повторного входа по устаревшему признаку.
 * Разрывы часовой истории и неверные OHLC прекращают прогон, лот не подменяется.
 */
export function prepareResearchMarket(symbol: string, lot: LotRules, candles: Candle[], signalHours = 1): ResearchMarket {
  if (!validWindow(candles, WARMUP + 1)
    || ![lot.minOrderAmt, lot.minOrderQty, lot.qtyStep].every(Number.isFinite)
    || !(lot.minOrderAmt > 0 && lot.qtyStep > 0 && lot.minOrderQty >= 0)) {
    throw new Error(`Некорректная история или лот ${symbol}`);
  }
  if (!Number.isInteger(signalHours) || signalHours < 1 || signalHours > 24
    || candles[0]!.time % (signalHours * HOUR)) throw new Error('Неверный период сигнала или начало блока');
  for (let i = 1; i < candles.length; i++) {
    if (candles[i]!.time - candles[i - 1]!.time !== HOUR) throw new Error(`Пропуск свечей ${symbol}`);
  }
  const features: (Feature | null)[] = Array(candles.length).fill(null);
  const bars: Candle[] = [];
  for (let offset = 0; offset + signalHours <= candles.length; offset += signalHours) {
    const block = candles.slice(offset, offset + signalHours);
    bars.push({ time: block[0]!.time, open: block[0]!.open, close: block.at(-1)!.close,
      high: Math.max(...block.map(c => c.high)), low: Math.min(...block.map(c => c.low)),
      volume: block.reduce((sum, c) => sum + c.volume, 0) });
  }
  for (let i = WARMUP; i < bars.length; i++) {
    const window = bars.slice(i - WARMUP + 1, i + 1);
    const prices = window.map(c => c.close);
    const close = prices.at(-1)!;
    const fast = ema(prices, 20)!;
    const medium = ema(prices, 50)!;
    const slow = ema(prices, 200)!;
    const previousFast = ema(prices.slice(0, -1), 20)!;
    const value = rsi(prices, 14)!;
    const previousRsi = rsi(prices.slice(0, -1), 14)!;
    const high = Math.max(...window.slice(-21, -1).map(c => c.high));
    const low = Math.min(...window.slice(-11, -1).map(c => c.low));
    const rising = medium > slow && close > slow;
    const rebound = rising && previousRsi < 30 && value >= 30;
    const breakout = rising && close > high;
    const pullback = rising && fast > medium && prices.at(-2)! <= previousFast && close > fast;
    const trendExit = close < low || close < slow;
    const mean = sma(prices, 20)!;
    const deviation = stdDev(prices, 20);
    let path = 0;
    for (let j = prices.length - 24; j < prices.length; j++) path += Math.abs(prices[j]! - prices[j - 1]!);
    const efficiency = path > 0 ? Math.abs(close - prices.at(-25)!) / path : 0;
    const range = efficiency < 0.3 && deviation > 0 && close < mean
      && close >= medium * 0.9 && previousRsi < 30 && value >= 30;
    const rangeExit = close >= mean || value > 55;
    features[(i + 1) * signalHours - 1] = {
      momentumPct: (close / prices.at(-25)! - 1) * 100,
      buy: { rebound, breakout, pullback,
        hybrid: breakout || rebound, consensus: breakout && value > 50 && value < 75,
        range, regime: efficiency >= 0.35 ? breakout : range },
      sell: { rebound: value > 65 || close < slow,
        breakout: trendExit, pullback: close < medium,
        hybrid: trendExit || value > 80, consensus: trendExit || value < 40,
        range: rangeExit, regime: trendExit },
    };
  }
  return { symbol, lot, candles, features };
}

/** Заранее заданные варианты одной гипотезы: сетка ограничена 16 профилями.
 * CLI исследует семейства последовательно; каждый профиль имеет неизменяемое имя.
 * Контрольный период не используется ни при генерации, ни при ранжировании.
 */
export function combinationProfiles(mode: ResearchMode): CombinationProfile[] {
  const profiles: CombinationProfile[] = [];
  for (const stopPct of [3, 6]) for (const trailingPct of [0, 8]) {
    for (const takePct of [0, 15]) for (const maxHoldHours of [72, 336]) {
      profiles.push({ mode, stopPct, trailingPct, takePct, maxHoldHours });
    }
  }
  return profiles;
}

/** Имитирует единственный счёт с максимум одной позицией на четырёх рынках.
 * Все деньги проходят через Ledger: нет суммирования доходов независимых счетов,
 * усреднения или плеча. Вход минимумом биржи, но максимум на половину счёта.
 * Сигнал по предыдущему закрытию; стоп/выход проверяются на текущем открытии.
 * Пик для trailing-stop берётся только из уже известных цен. После потери
 * accountDrawdownPct от пика счёт прекращает входы до конца испытания.
 * Закрытия свечей учитываются в просадке; исполнение на экстремумах не предполагается.
 */
export function simulateCombination(markets: readonly ResearchMarket[], from: number, to: number,
  profile: CombinationProfile, options: ResearchOptions = RESEARCH_COSTS): CombinationResult {
  if (!markets.length || from >= to || ![from, to, ...Object.values(options),
    profile.stopPct, profile.trailingPct, profile.takePct, profile.maxHoldHours].every(Number.isFinite)
    || options.startRub <= 0 || options.rubPerUsdt <= 0 || options.feePct < 0 || options.slippagePct < 0
    || options.accountDrawdownPct <= 0 || options.accountDrawdownPct > 100
    || profile.stopPct <= 0 || profile.trailingPct < 0 || profile.takePct < 0 || profile.maxHoldHours <= 0) {
    throw new Error('Неверные параметры исследования');
  }
  const clock = markets[0]!.candles;
  for (const m of markets) {
    if (m.candles.length !== clock.length || m.candles.some((c, i) => c.time !== clock[i]!.time)) {
      throw new Error('Истории пар не выровнены');
    }
    if (m.features.length !== clock.length) throw new Error('Нет подготовленных признаков');
  }
  const startIndex = clock.findIndex(c => c.time >= from);
  const endIndex = clock.findIndex(c => c.time >= to);
  const stopIndex = endIndex < 0 ? clock.length : endIndex;
  if (startIndex <= WARMUP || clock[0]!.time > from || clock.at(-1)!.time + HOUR < to
    || from % HOUR || to % HOUR) throw new Error('Недостаточный период или прогрев');
  let balance = options.startRub / options.rubPerUsdt;
  let peak = balance;
  let maxDrawdownPct = 0;
  let halted = false;
  let nextEntry = from;
  let halfEquity = balance;
  let open: { market: ResearchMarket; ledger: Ledger; entryTime: number;
    entryPrice: number; peakPrice: number; quantity: number; exitMode: ResearchMode } | null = null;
  const trades: ResearchTrade[] = [];
  const curve: CombinationResult['curve'] = [];
  /** Закрывает текущую позицию через Ledger, сохраняя объём и обе комиссии.
   * Вызывается только на доступной цене открытия либо плановом финальном закрытии.
   */
  function close(price: number, time: number, reason: string): void {
    if (!open) return;
    const trade = open.ledger.sell(price)!;
    balance = open.ledger.cash;
    trades.push({ symbol: open.market.symbol, entryTime: open.entryTime, exitTime: time,
      entryPrice: open.entryPrice, exitPrice: price, quantity: open.quantity,
      feesRub: open.ledger.feesPaid * options.rubPerUsdt,
      pnlRub: trade.pnlUsdt! * options.rubPerUsdt, reason });
    open = null;
    nextEntry = time + 6 * HOUR;
  }
  /** Обновляет наблюдаемую просадку на общей шкале всего счёта. */
  function mark(equity: number): void {
    peak = Math.max(peak, equity);
    maxDrawdownPct = Math.max(maxDrawdownPct, (1 - equity / peak) * 100);
  }
  for (let i = startIndex; i < stopIndex; i++) {
    const time = clock[i]!.time;
    if (open) {
      const candle = open.market.candles[i]!;
      open.ledger.mark(candle.open);
      mark(open.ledger.equity);
      const f = open.market.features[i - 1];
      let reason = '';
      if (open.ledger.equity <= peak * (1 - options.accountDrawdownPct / 100)) {
        reason = 'account-stop'; halted = true;
      } else if (candle.open <= open.ledger.entryPrice * (1 - profile.stopPct / 100)) reason = 'stop';
      else if (profile.trailingPct > 0 && candle.open <= open.peakPrice * (1 - profile.trailingPct / 100)) reason = 'trailing';
      else if (profile.takePct > 0 && candle.open >= open.ledger.entryPrice * (1 + profile.takePct / 100)) reason = 'target';
      else if (time - open.entryTime >= profile.maxHoldHours * HOUR) reason = 'time';
      else if (f?.sell[open.exitMode]) reason = 'signal';
      if (reason) close(candle.open, time, reason);
    } else if (!halted && time >= nextEntry) {
      const choices = markets.filter(m => m.features[i - 1]?.buy[profile.mode])
        .sort((a, b) => b.features[i - 1]!.momentumPct - a.features[i - 1]!.momentumPct
          || a.symbol.localeCompare(b.symbol));
      for (const market of choices) {
        const price = market.candles[i]!.open;
        const fill = price * (1 + options.slippagePct / 100);
        const qty = lotQty(fill, market.lot);
        if (qty * fill * (1 + options.feePct / 100) > balance * 0.5) continue;
        const ledger = new Ledger(balance, { feePct: options.feePct, slippagePct: options.slippagePct,
          lot: market.lot, orderUsdt: 0, orderPct: 0, enforceMinOrder: true });
        if (!ledger.buy(price)) continue;
        // Режим выхода фиксируется при входе: смена ER не должна превращать
        // трендовую позицию в сделку возврата к средней и преждевременно закрывать её.
        const exitMode = profile.mode === 'regime'
          ? (market.features[i - 1]!.buy.range ? 'range' : 'breakout') : profile.mode;
        open = { market, ledger, entryTime: time, entryPrice: price, peakPrice: fill,
          quantity: ledger.position, exitMode };
        break;
      }
    }
    if (open) {
      const price = open.market.candles[i]!.close;
      open.ledger.mark(price);
      open.peakPrice = Math.max(open.peakPrice, price);
    }
    const equity = open ? open.ledger.equity : balance;
    mark(equity);
    // Комиссия закрытия тоже может пересечь предел: новый вход после неё запрещён.
    if (!open && equity <= peak * (1 - options.accountDrawdownPct / 100)) halted = true;
    if (time + HOUR <= from + (to - from) / 2) halfEquity = equity;
    curve.push({ time: time + HOUR, equityRub: equity * options.rubPerUsdt });
  }
  if (open) close(open.market.candles[stopIndex - 1]!.close, to, 'end');
  mark(balance);
  curve[curve.length - 1] = { time: to, equityRub: balance * options.rubPerUsdt };
  const endRub = balance * options.rubPerUsdt;
  const pnlRub = endRub - options.startRub;
  return { endRub, pnlRub, annualPct: pnlRub / options.startRub * 100 * 365 * 86_400_000 / (to - from),
    maxDrawdownPct, firstHalfPct: (halfEquity * options.rubPerUsdt / options.startRub - 1) * 100,
    lastHalfPct: (balance / halfEquity - 1) * 100, halted,
    feesRub: trades.reduce((sum, t) => sum + t.feesRub, 0), trades, curve };
}
