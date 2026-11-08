import type { Candle } from '../types.js';

/** Проверяет используемое окно RSI, Donchian и EMA Ribbon перед сигналом.
 * Неполная история, неверный OHLC, нечисловая цена или нарушенный порядок
 * времени запрещают сделку. Закрытость свечей обеспечивает splitClosed в движке.
 */
export function validWindow(candles: readonly Candle[], minimum: number): boolean {
  if (candles.length < minimum) return false;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if (![c.time, c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite)
      || c.open <= 0 || c.low <= 0 || c.close <= 0 || c.volume < 0
      || c.high < Math.max(c.open, c.close) || c.low > Math.min(c.open, c.close)
      || (i > 0 && c.time <= candles[i - 1]!.time)) return false;
  }
  return true;
}
