import type { OHLCBar } from '@tradecanvas/chart';

/** 北京时间的固定偏移（无夏令时）。 */
const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

/**
 * 把升序的源 K 线聚合成更大的固定周期。
 * 时间桶：日内周期按 UTC epoch 对齐；日线（1d）按北京时间 00:00 对齐（图表和日志都按北京时间显示）。
 * 不补造任何缺口 K 线（周末/休市保持空白）。
 */
export function aggregateBars(source: readonly OHLCBar[], targetSeconds: number): OHLCBar[] {
  const targetMs = targetSeconds * 1000;
  const alignShift = targetSeconds === 86400 ? BEIJING_OFFSET_MS : 0;
  const result: OHLCBar[] = [];
  let current: OHLCBar | null = null;
  let currentBucket = -1;

  for (const bar of source) {
    const bucket = Math.floor((bar.time + alignShift) / targetMs) * targetMs - alignShift;
    if (current == null || bucket !== currentBucket) {
      if (current) result.push(current);
      currentBucket = bucket;
      current = {
        time: bucket,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
      };
    } else {
      if (bar.high > current.high) current.high = bar.high;
      if (bar.low < current.low) current.low = bar.low;
      current.close = bar.close;
      current.volume += bar.volume;
    }
  }
  if (current) result.push(current);
  return result;
}

/**
 * 合并两批同周期 K 线：同一时间以 incoming 为准（更新/修正最新数据），
 * existing 中更早且 incoming 没覆盖到的历史继续保留。
 */
export function mergeBars(existing: readonly OHLCBar[], incoming: readonly OHLCBar[]): { bars: OHLCBar[]; added: number; updated: number } {
  const byTime = new Map<number, OHLCBar>();
  for (const bar of existing) byTime.set(bar.time, bar);
  let added = 0;
  let updated = 0;
  for (const bar of incoming) {
    if (byTime.has(bar.time)) updated++;
    else added++;
    byTime.set(bar.time, bar);
  }
  const bars = [...byTime.values()].sort((a, b) => a.time - b.time);
  return { bars, added, updated };
}

/** 找到第一个 time >= timestamp 的下标。 */
export function lowerBoundByTime(bars: readonly OHLCBar[], timestamp: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid]!.time < timestamp) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
