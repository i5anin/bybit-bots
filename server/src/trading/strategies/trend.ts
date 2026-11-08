import { closes, ema } from '../indicators.js';
import type { Strategy } from '../types.js';
import { validWindow } from './valid-window.js';

/** Пробой канала предыдущих 20 свечей для Bot и runBacktest.
 * Последняя сигнальная свеча исключена из канала; неверный OHLC или
 * порядок времени запрещает сигнал. Правила корректного пробоя сохранены.
 */
export function donchianBreakout(): Strategy {
  return {
    name: 'Donchian Breakout (20)',
    /** Сравнивает последнее закрытие с каналом без включения сигнальной свечи. */
    signal(candles) {
      const recent = candles.slice(-21);
      if (!validWindow(recent, 21)) return 'hold';
      const last = recent[20]!;
      let high = -Infinity;
      let low = Infinity;
      for (let i = 0; i < 20; i++) {
        high = Math.max(high, recent[i]!.high);
        low = Math.min(low, recent[i]!.low);
      }
      if (last.close > high) return 'buy';
      if (last.close < low) return 'sell';
      return 'hold';
    },
  };
}

const RIBBON = [5, 10, 15, 20, 25];

/** Трендовый веер EMA для Bot и исторических прогонов.
 * Все переданные свечи участвуют в затравке EMA и проходят validWindow;
 * сигнал дают только строго упорядоченные конечные значения пяти EMA.
 */
export function emaRibbon(): Strategy {
  return {
    name: 'EMA Ribbon (5/10/15/20/25)',
    /** Строит строго упорядоченный веер после проверки истории и готовности всех EMA. */
    signal(candles) {
      const c = closes(candles);
      if (!validWindow(candles, 25)) return 'hold';
      const values: number[] = [];
      for (const period of RIBBON) {
        const value = ema(c, period);
        if (value === null || !Number.isFinite(value)) return 'hold';
        values.push(value);
      }
      // Бычий веер: быстрая EMA выше медленных (ema5 > ema10 > ... > ema25).
      // Сравнение строгое: на ровном рынке все EMA равны, и нестрогое условие
      // объявляло веер бычьим и медвежьим сразу — с покупкой.
      const bullish = values.every((x, i) => i === 0 || x < values[i - 1]!);
      const bearish = values.every((x, i) => i === 0 || x > values[i - 1]!);
      if (bullish) return 'buy';
      if (bearish) return 'sell';
      return 'hold';
    },
  };
}
