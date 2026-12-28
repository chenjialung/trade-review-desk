/**
 * 币安 K 线对齐 MT5 作息的规则（与 server.mjs 的 MT5_SESSIONS / isMt5Closed 保持一致）。
 *
 * MT5（IC Markets）服务器时间 = UTC + 2 小时（冬令时）或 + 3 小时（夏令时，3 月最后一个周日
 * 01:00 UTC ~ 10 月最后一个周日 01:00 UTC）。黄金官方交易时间为服务器时间每日 01:02–23:57，
 * 周五 23:57 收盘后直到周一 01:02 都没有 K 线。币安是 24 小时交易，所以按这张表把休市时段的
 * K 线剔除，让币安黄金和 MT5 黄金的 K 线一一对应。
 */

export interface Mt5SessionRule {
  /** 服务器时间当天开盘分钟数（从 00:00 起算） */
  openMin: number;
  /** 服务器时间当天收盘分钟数（从 00:00 起算；24*60 表示到午夜） */
  closeMin: number;
  /** 是否剔除每天收盘后到次日开盘前的那段休市 */
  dailyBreak: boolean;
}

export const MT5_SESSIONS: Record<string, Mt5SessionRule> = {
  XAUUSDT: { openMin: 1 * 60 + 2, closeMin: 23 * 60 + 57, dailyBreak: true },
  CLUSDT: { openMin: 0, closeMin: 24 * 60, dailyBreak: false },
};

/** 某年某月最后一个周日 00:00（按 UTC 计）的毫秒时间戳。month 为 0-11。 */
function lastSundayUtc(year: number, month: number): number {
  const d = new Date(Date.UTC(year, month + 1, 0));
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.getTime();
}

/** MT5 服务器时区相对 UTC 的小时数（IC Markets：夏令时 +3，其余 +2）。 */
export function mt5ServerOffsetHours(utcMs: number): number {
  const year = new Date(utcMs).getUTCFullYear();
  const start = lastSundayUtc(year, 2) + 3_600_000; // 3 月最后一个周日 01:00
  const end = lastSundayUtc(year, 9) + 3_600_000; // 10 月最后一个周日 01:00
  return utcMs >= start && utcMs < end ? 3 : 2;
}

/** 把 UTC 毫秒时间戳换算成 MT5 服务器时间的毫秒时间戳。 */
export function toMt5ServerMs(utcMs: number): number {
  return utcMs + mt5ServerOffsetHours(utcMs) * 3_600_000;
}

/** 按 MT5 作息判断这一根（按 K 线开盘时间）是否休市；symbol 为币安合约代码。 */
export function isMt5Closed(utcMs: number, symbol: string): boolean {
  const rule = MT5_SESSIONS[symbol];
  const serverMs = toMt5ServerMs(utcMs);
  const day = Math.floor(serverMs / 86_400_000);
  const dow = ((day % 7) + 7 + 4) % 7; // 0=周日 … 5=周五 6=周六
  if (dow === 0 || dow === 6) return true; // 周六、周日整段休市
  if (!rule) return false;
  const minute = Math.floor((serverMs % 86_400_000) / 60_000);
  if (dow === 5 && minute >= rule.closeMin) return true; // 周五收盘之后
  if (dow === 1 && minute < rule.openMin) return true; // 周一开盘之前
  if (rule.dailyBreak && (minute >= rule.closeMin || minute < rule.openMin)) return true; // 每日休市
  return false;
}
