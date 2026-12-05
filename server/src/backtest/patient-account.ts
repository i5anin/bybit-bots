import { Ledger } from '../trading/ledger.js';
import { validWindow } from '../trading/strategies/valid-window.js';
import { rotationScore } from './momentum-rotation.js';
import type { MarketHistory } from './single-account.js';

export interface PatientPlan {
  startRub: number;
  rubPerUsdt: number;
  feePct: number;
  slippagePct: number;
  maximumBuys: number;
  addDropPct: number;
  targetNetPct: number;
}
export const PATIENT_PLAN: Readonly<PatientPlan> = Object.freeze({
  startRub: 10_000, rubPerUsdt: 80.5573, feePct: 0.1, slippagePct: 0.02,
  maximumBuys: 4, addDropPct: 10, targetNetPct: 1.5,
});
const HOUR = 3_600_000;
const ENTRY = { lookbackDays: 7, averageDays: 20, rebalanceDays: 1, stopPct: 0 };

/** Проверяет конечное усреднение без плеча на одном суммарном счёте.
 * CLI делит начальный бюджет поровну между заранее выбранными активами;
 * переводы между частями и пополнения отсутствуют. После четырёх покупок
 * позиция только ожидает выхода. Вход — прошлое закрытие выше средней
 * за 20 суток и положительный импульс за 7 суток; усреднение — падение от
 * последней покупки. Сигналы по завершённой свече, исполнение по следующему
 * открытию; докупка отменяется, если открытие уже выше уровня усреднения.
 * Продажа разрешена лишь при достижении чистой цели и по прошлому
 * закрытию, и по доступному открытию с обеими комиссиями и проскальзыванием.
 * Открытые позиции не закрывает принудительно: результат включает их
 * ликвидационную стоимость, скрывать убыток ожиданием нельзя.
 */
export function simulatePatientAccount(markets: readonly MarketHistory[], from: number, to: number,
  plan: PatientPlan = PATIENT_PLAN) {
  if (!markets.length || new Set(markets.map(m => m.symbol)).size !== markets.length
    || ![from, to, ...Object.values(plan)].every(Number.isFinite)
    || from >= to || from % HOUR || to % HOUR || plan.startRub <= 0 || plan.rubPerUsdt <= 0
    || !Number.isInteger(plan.maximumBuys) || plan.maximumBuys < 1
    || plan.addDropPct <= 0 || plan.addDropPct >= 100 || plan.targetNetPct <= 0
    || plan.feePct < 0 || plan.feePct >= 100 || plan.slippagePct < 0 || plan.slippagePct >= 100) {
    throw new Error('Неверный план счёта с усреднением');
  }
  const clock = markets[0]!.candles;
  for (const market of markets) {
    if (!validWindow(market.candles, 2) || market.candles.length !== clock.length
      || !Object.values(market.lot).every(Number.isFinite) || market.lot.minOrderAmt <= 0
      || market.lot.qtyStep <= 0 || market.lot.minOrderQty < 0
      || market.candles.some((c, i) => c.time !== clock[i]!.time
        || (i > 0 && c.time - clock[i - 1]!.time !== HOUR))) {
      throw new Error(`Некорректная история ${market.symbol}`);
    }
  }
  const first = clock.findIndex(c => c.time >= from);
  const last = clock.findIndex(c => c.time >= to);
  const end = last < 0 ? clock.length : last;
  if (first < 20 * 24 + 1 || clock.at(-1)!.time + HOUR < to || end <= first) {
    throw new Error('Недостаточно прогрева или истории');
  }
  const parts = markets.map(market => ({ market, buys: 0, lastBuy: 0, since: 0,
    ledger: new Ledger(plan.startRub / plan.rubPerUsdt / markets.length, {
      feePct: plan.feePct, slippagePct: plan.slippagePct, lot: market.lot,
      orderPct: 100 / plan.maximumBuys, enforceMinOrder: true,
    }) }));
  const operations: { time: number; symbol: string; side: 'buy' | 'sell'; price: number;
    quantity: number; feesRub: number; pnlRub: number | null }[] = [];
  const curve: { time: number; equityRub: number }[] = [];
  let peak = plan.startRub, maxDrawdownPct = 0, realizedRub = 0;

  /** Оценивает доступную после продажи сумму с комиссией и проскальзыванием. */
  function proceeds(ledger: Ledger, price: number): number {
    return ledger.position * price * (1 - plan.slippagePct / 100) * (1 - plan.feePct / 100);
  }

  for (let i = first; i < end; i++) {
    for (const part of parts) {
      const { market, ledger } = part;
      const candle = market.candles[i]!, previous = market.candles[i - 1]!.close;
      const feesBefore = ledger.feesPaid;
      const quantityBefore = ledger.position;
      const target = ledger.entryCost * (1 + plan.targetNetPct / 100);
      if (ledger.position > 0 && proceeds(ledger, previous) >= target && proceeds(ledger, candle.open) >= target) {
        const trade = ledger.sell(candle.open)!;
        const pnlRub = trade.pnlUsdt! * plan.rubPerUsdt;
        realizedRub += pnlRub;
        operations.push({ time: candle.time, symbol: market.symbol, side: 'sell', price: candle.open,
          quantity: quantityBefore, feesRub: (ledger.feesPaid - feesBefore) * plan.rubPerUsdt, pnlRub });
        part.buys = 0;
      } else {
        const entry = ledger.position === 0 && candle.time % (24 * HOUR) === 0
          && rotationScore(market, i, ENTRY) !== null;
        const addLimit = part.lastBuy * (1 - plan.addDropPct / 100);
        // Скачок вверх между сигналом и исполнением не должен превращать
        // усреднение вниз в покупку по цене выше объявленного уровня.
        const add = ledger.position > 0 && part.buys < plan.maximumBuys
          && previous <= addLimit && candle.open <= addLimit;
        // Доля остатка обеспечивает четыре приблизительно равные покупки,
        // не удваивая ставку после убытка и не занимая деньги других активов.
        if (entry || add) {
          ledger.costs.orderPct = 100 / (plan.maximumBuys - part.buys);
          if (ledger.buy(candle.open, true)) {
            if (!quantityBefore) part.since = candle.time;
            part.buys++;
            part.lastBuy = candle.open;
            operations.push({ time: candle.time, symbol: market.symbol, side: 'buy', price: candle.open,
              quantity: ledger.position - quantityBefore,
              feesRub: (ledger.feesPaid - feesBefore) * plan.rubPerUsdt, pnlRub: null });
          }
        }
      }
      ledger.mark(candle.close);
    }
    const equityRub = parts.reduce((sum, p) => sum + p.ledger.cash + proceeds(p.ledger, p.ledger.lastPrice), 0) * plan.rubPerUsdt;
    peak = Math.max(peak, equityRub);
    maxDrawdownPct = Math.max(maxDrawdownPct, (1 - equityRub / peak) * 100);
    curve.push({ time: clock[i]!.time + HOUR, equityRub });
  }
  const endRub = curve.at(-1)!.equityRub;
  const openPositions = parts.filter(p => p.ledger.position > 0).map(p => ({
    symbol: p.market.symbol, buys: p.buys, since: p.since, quantity: p.ledger.position,
    entryCostRub: p.ledger.entryCost * plan.rubPerUsdt,
    liquidationRub: proceeds(p.ledger, p.ledger.lastPrice) * plan.rubPerUsdt,
    unrealizedRub: (proceeds(p.ledger, p.ledger.lastPrice) - p.ledger.entryCost) * plan.rubPerUsdt,
    waitingDays: (to - p.since) / (24 * HOUR),
  }));
  return { startRub: plan.startRub, endRub, pnlRub: endRub - plan.startRub, realizedRub,
    unrealizedRub: openPositions.reduce((sum, p) => sum + p.unrealizedRub, 0),
    annualPct: (endRub / plan.startRub - 1) * 100 * 365 * 24 * HOUR / (to - from),
    feesRub: parts.reduce((sum, p) => sum + p.ledger.feesPaid, 0) * plan.rubPerUsdt,
    maxDrawdownPct, closed: operations.filter(o => o.side === 'sell').length,
    cashRub: parts.reduce((sum, p) => sum + p.ledger.cash, 0) * plan.rubPerUsdt,
    openPositions, operations, curve };
}
