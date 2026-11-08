import type { BybitClient } from '../market/bybit.js';
import type { BotStats, Stats, TradeRow } from '../stats/stats.types.js';
import type { ChartPoint, ChartTrade } from './chart.js';
import { svgToPng } from './chart.js';

export interface TopBotPanel {
  bot: BotStats;
  prices: ChartPoint[];
  trades: ChartTrade[];
}
const WIDTH = 1080;
const HOURS = 72;
const SPAN = HOURS * 3_600_000;
const PANEL = 520;

/** Экранирует имена ботов и подписи из API перед включением в SVG. */
function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Форматирует рубли с копейками, чтобы комиссии малого расчётного счёта не исчезали. */
function money(value: number, sign = false): string {
  return `${sign && value > 0 ? '+' : ''}${value.toLocaleString('ru-RU', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  })} ₽`;
}

/** Рисует до трёх отдельных панелей цены, не сводные столбики стратегий.
 * Вызывается buildTopBotsChart; результат и комиссии пропорционально приведены
 * к 1000 ₽, а годовые остаются процентами фактической сессии. Сделки и цены
 * имеют общую шкалу, чтобы отметки вне диапазона закрытий не исчезали.
 */
export function renderTopBotsSvg(panels: readonly TopBotPanel[], now: number, from = now - SPAN): string {
  const height = 150 + panels.length * PANEL + 100;
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}">`,
    `<rect width="100%" height="100%" fill="#12151c"/><g font-family="DejaVu Sans,Arial" fill="#dfe4ee">`,
    `<text x="32" y="48" font-size="30" font-weight="bold">Топ-${panels.length} отдельных ботов · входы и выходы</text>`,
    '<text x="32" y="86" font-size="20" fill="#a6b2c5">Цена и сделки · расчёт на старт 1 000 ₽ · время МСК</text>',
    '<text x="32" y="118" font-size="18" fill="#a6b2c5">▲ вход · ▼ выход · прибыль с начала сессии, комиссии уже вычтены</text>'];
  panels.forEach((panel, rank) => {
    const { bot, prices, trades } = panel;
    const top = 155 + rank * PANEL;
    const capital = bot.equityRub - bot.pnlRub;
    const factor = capital > 0 ? 1000 / capital : 1;
    const fees = bot.equity > 0 ? bot.fees * bot.equityRub / bot.equity * factor : 0;
    const apr = bot.aprPct === null ? '—' : `${bot.aprPct > 0 ? '+' : ''}${bot.aprPct.toFixed(1)}%`;
    const title = `${rank + 1}. ${bot.symbol.replace(/USDT$/, '/USDT')} · ${bot.name}`;
    out.push(`<rect x="16" y="${top - 15}" width="1048" height="${PANEL - 22}" rx="14" fill="#171b24" stroke="#293344"/>`,
      `<text x="32" y="${top + 20}" font-size="24" font-weight="bold">${esc(title.length > 65 ? `${title.slice(0, 64)}…` : title)}</text>`,
      `<text x="32" y="${top + 54}" font-size="21">С начала ${money(bot.pnlRub * factor, true)} · годовых ${apr} · комиссии ${money(fees)}</text>`);
    if (prices.length < 2) {
      out.push(`<text x="32" y="${top + 240}" font-size="22">Котировки временно недоступны</text>`);
      return;
    }
    const values = [...prices.map(p => p.price), ...trades.map(t => t.price)];
    const minimum = Math.min(...values), maximum = Math.max(...values);
    const pad = (maximum - minimum || maximum * 0.01) * 0.08;
    const low = minimum - pad, high = maximum + pad;
    const left = 120, right = 1030, base = top + 411, plotTop = top + 105;
    const x = (time: number) => left + (time - from) / (now - from) * (right - left);
    const y = (price: number) => base - (price - low) / (high - low) * (base - plotTop);
    for (let i = 0; i <= 4; i++) {
      const p = low + (high - low) * i / 4;
      out.push(`<path d="M${left} ${y(p)} H${right}" stroke="#293344"/>`,
        `<text x="110" y="${y(p) + 5}" text-anchor="end" font-size="15" fill="#a6b2c5">${p.toPrecision(4)}</text>`);
    }
    const path = prices.map((p, i) => `${i ? 'L' : 'M'}${x(p.time).toFixed(1)} ${y(p.price).toFixed(1)}`).join(' ');
    out.push(`<path d="${path}" fill="none" stroke="#8fb4ff" stroke-width="2.7"/>`);
    for (const trade of trades) {
      const px = x(trade.time), py = y(trade.price), buy = trade.side === 'buy';
      const shape = buy ? `${px},${py - 7} ${px - 7},${py + 7} ${px + 7},${py + 7}`
        : `${px},${py + 7} ${px - 7},${py - 7} ${px + 7},${py - 7}`;
      out.push(`<polygon points="${shape}" fill="${buy ? '#4ec9a0' : '#ffb75e'}" stroke="#12151c" stroke-width="1"/>`);
    }
    for (let i = 0; i <= 3; i++) {
      const time = from + (now - from) * i / 3;
      const label = new Date(time).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow',
        day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
      out.push(`<text x="${x(time)}" y="${base + 30}" text-anchor="middle" font-size="14" fill="#a6b2c5">${label}</text>`);
    }
    out.push(`<text x="32" y="${top + 476}" font-size="17" fill="#a6b2c5">Сделок на графике: ${trades.length} · позиция ${bot.position > 0 ? 'открыта' : 'закрыта'} · цена USDT</text>`);
  });
  const stamp = new Date(now).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
  out.push(`<text x="32" y="${height - 62}" font-size="17" fill="#a6b2c5">${esc(stamp)} МСК · лидеры выбраны по прибыли с начала текущей сессии</text>`,
    `<text x="32" y="${height - 32}" font-size="16" fill="#a6b2c5">Старт 1 000 ₽ — пропорциональный расчёт; годовые не являются прогнозом.</text>`, '</g></svg>');
  return out.join('');
}

/** Строит фото регулярного отчёта и /now по трём самым прибыльным счетам.
 * TelegramService передаёт полную историю allTrades, поэтому ограничения
 * последних 100 операций пары нет. Котировки одинаковой пары запрашиваются
 * один раз; ошибка одного запроса оставляет остальные панели доступными.
 * Окно минимум 72 часа расширяется до входа текущей/последней позиции,
 * но максимум до 30 дней; для длинного окна берутся часовые свечи.
 */
export async function buildTopBotsChart(stats: Stats, allTrades: readonly TradeRow[],
  bybit: Pick<BybitClient, 'klines'>, now: number): Promise<Buffer | null> {
  const bots = [...stats.bots].filter(b => Number.isFinite(b.pnlRub))
    .sort((a, b) => b.pnlRub - a.pnlRub || a.key.localeCompare(b.key)).slice(0, 3);
  if (!bots.length) return null;
  const rowsForBot = new Map<string, TradeRow[]>();
  let from = now - SPAN;
  for (const bot of bots) {
    const rows = allTrades.filter(t => t.symbol === bot.symbol && t.bot === bot.name
      && Date.parse(t.time) <= now && Number(t.price) > 0 && Number.isFinite(Number(t.price))
      && (t.side === 'buy' || t.side === 'sell')).sort((a, b) => a.time.localeCompare(b.time));
    rowsForBot.set(bot.key, rows);
    const lastSell = rows.findLastIndex(t => t.side === 'sell');
    const previousSell = bot.position > 0 ? lastSell
      : rows.slice(0, lastSell).findLastIndex(t => t.side === 'sell');
    const entry = rows.slice(previousSell + 1).find(t => t.side === 'buy');
    if (entry) from = Math.min(from, Date.parse(entry.time) - 3_600_000);
  }
  from = Math.max(from, now - 30 * 86_400_000);
  const interval = now - from <= 9 * 86_400_000 ? '15' : '60';
  const candleMs = Number(interval) * 60_000;
  const limit = Math.min(1000, Math.ceil((now - from) / candleMs) + 1);
  const cache = new Map<string, Promise<ChartPoint[]>>();
  for (const bot of bots) {
    if (cache.has(bot.symbol)) continue;
    cache.set(bot.symbol, bybit.klines(bot.symbol, interval, limit).then(candles => candles
      .map(c => ({ time: c.time + candleMs, price: c.close }))
      .filter(p => p.time >= from && p.time <= now && Number.isFinite(p.price) && p.price > 0)
      .sort((a, b) => a.time - b.time)).catch(() => []));
  }
  const panels = await Promise.all(bots.map(async bot => ({ bot, prices: await cache.get(bot.symbol)!,
    trades: rowsForBot.get(bot.key)!.filter(t => Date.parse(t.time) >= from)
      .map(t => ({ time: Date.parse(t.time), price: Number(t.price), side: t.side as 'buy' | 'sell' })),
  })));
  return svgToPng(renderTopBotsSvg(panels, now, from));
}
