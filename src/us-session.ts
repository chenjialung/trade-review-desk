import type { OHLCBar } from '@tradecanvas/chart';

/**
 * US500 只保留「美盘」时段的 K 线。
 *
 * 美股常规交易时段：纽约时间 09:30–16:00（自动跟随夏令时），周六、周日全部剔除。
 * 对应北京时间：冬令时 22:30–次日 05:00，夏令时 21:30–次日 04:00。
 */
export const US_SESSION_LABEL = '美盘（纽约 09:30–16:00）';

const HOUR_MS = 3600 * 1000;

function nthSundayUtc(year: number, month: number, nth: number, hourUtc: number): number {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const firstDow = first.getUTCDay(); // 0 = 周日
  const day = 1 + ((7 - firstDow) % 7) + (nth - 1) * 7;
  return Date.UTC(year, month - 1, day, hourUtc);
}

/** 纽约东部的 UTC 偏移（毫秒）：夏令时 -4h，冬令时 -5h（美国 2007 年后的规则） */
function newYorkOffsetMs(utcMs: number): number {
  const year = new Date(utcMs).getUTCFullYear();
  const dstStart = nthSundayUtc(year, 3, 2, 7); // 3 月第二个周日 02:00 EST = 07:00 UTC
  const dstEnd = nthSundayUtc(year, 11, 1, 6); // 11 月第一个周日 02:00 EDT = 06:00 UTC
  const isDst = utcMs >= dstStart && utcMs < dstEnd;
  return isDst ? -4 * HOUR_MS : -5 * HOUR_MS;
}

/** 该 UTC 毫秒是否落在美股常规时段内（纽约当地周一至周五 09:30 ≤ 时间 < 16:00） */
export function isUsSessionTime(utcMs: number): boolean {
  const local = new Date(utcMs + newYorkOffsetMs(utcMs));
  const dow = local.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const minutes = local.getUTCHours() * 60 + local.getUTCMinutes();
  return minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

/** 过滤出美盘 K 线；输入已按时间升序 */
export function filterUsSessionBars<T extends Pick<OHLCBar, 'time'>>(bars: readonly T[]): T[] {
  const out: T[] = [];
  for (const bar of bars) {
    if (isUsSessionTime(bar.time)) out.push(bar);
  }
  return out;
}
