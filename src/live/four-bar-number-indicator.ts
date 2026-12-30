/**
 * 「每 4 根计数」只读覆盖层（画在行情图上，不会变成用户画线、不会被选中或保存进画线列表）。
 *
 * 计数规则：
 * - 分钟级（1m / 5m / 15m / 30m）：每个交易日的第一根 K 线重新从 1 数；
 *   连续 24/7 市场按北京时间自然日零点；有休市缺口的市场（如 US500 常规时段）按缺口后的第一根，
 *   因此跨北京时间零点的同一个美盘时段不会被错误重置；
 * - 小时级（1h / 4h）：每周的第一根 K 线重新从 1 数；
 * - 日线：每年的第一根 K 线重新从 1 数。
 * 每数到 4 的倍数，就在该 K 线最低价下方写一个数字（4、8、12…）。
 * 时间口径与图表一致，使用 Asia/Shanghai。
 */
import { barIndexToX, priceToY, type Chart, type OHLCBar, type OverlayPlugin } from '@tradecanvas/chart';

export const FOUR_BAR_OVERLAY_ID = 'trade-review-desk-four-bar-count';
export type FourBarResetMode = 'day' | 'week' | 'year';
export type FourBarMarketMode = 'auto' | 'session' | 'continuous';

export interface FourBarMark {
  /** 当前图表数据数组中的下标（与 chart.getData() 对齐）。 */
  index: number;
  /** 从本周期第一根开始累计的序号（4、8、12…）。 */
  count: number;
  /** 所在日 / 周 / 年的键，用于调试与测试。 */
  periodKey: string;
}

export interface FourBarCountSeed {
  /** 前一窗口中同一根首K已经确定的序号。 */
  firstCount: number;
  firstPeriodKey: string;
}

interface FourBarCountState extends FourBarMark { time: number }

const SH_TZ = 'Asia/Shanghai';
const DAY_MS = 86_400_000;
const DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: SH_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});
const registeredCharts = new WeakSet<Chart>();

/** 周期 → 重置口径。 */
export function fourBarResetMode(timeframe: string): FourBarResetMode {
  const tf = String(timeframe || '').trim().toLowerCase();
  if (/^\d+[dw]$/.test(tf)) return 'year';
  if (/^\d+h$/.test(tf)) return 'week';
  return 'day';
}

function shanghaiParts(timeMs: number): { y: number; m: number; d: number } {
  const parts = DATE_FMT.formatToParts(new Date(timeMs));
  const pick = (type: string): number => Number(parts.find((p) => p.type === type)?.value || 0);
  return { y: pick('year'), m: pick('month'), d: pick('day') };
}

export function fourBarPeriodKey(timeMs: number, mode: FourBarResetMode): string {
  const { y, m, d } = shanghaiParts(timeMs);
  if (mode === 'year') return String(y);
  const dayKey = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  if (mode === 'day') return dayKey;
  const wall = Date.UTC(y, m - 1, d);
  const dow = new Date(wall).getUTCDay(); // 0=周日
  const monday = wall - ((dow + 6) % 7) * DAY_MS;
  return `W${new Date(monday).toISOString().slice(0, 10)}`;
}

/** 计算应标注的 K 线下标与序号。纯函数，便于单测。 */
export function computeFourBarMarks(
  bars: ReadonlyArray<Pick<OHLCBar, 'time'>>,
  timeframe: string,
  marketMode: FourBarMarketMode = 'auto',
  seed?: FourBarCountSeed,
): FourBarMark[] {
  return computeFourBarCountStates(bars, timeframe, marketMode, seed)
    .filter((x) => x.count % 4 === 0)
    .map(({ index, count, periodKey }) => ({ index, count, periodKey }));
}

function computeFourBarCountStates(
  bars: ReadonlyArray<Pick<OHLCBar, 'time'>>,
  timeframe: string,
  marketMode: FourBarMarketMode,
  seed?: FourBarCountSeed,
): FourBarCountState[] {
  const mode = fourBarResetMode(timeframe);
  // 分钟级交易日的“第一根”：有隔夜/休市缺口的市场（US500、黄金、外汇）按缺口后第一根重置；
  // 连续 24/7 市场（如币安永续）没有缺口时，才按北京时间自然日零点重置。
  // 这样 US500 的 22:30→次日 05:00 同一个交易时段不会在北京时间 00:00 被误切成两天。
  const diffs: number[] = [];
  for (let i = 1; i < bars.length; i += 1) {
    const d = Number(bars[i]?.time) - Number(bars[i - 1]?.time);
    if (Number.isFinite(d) && d > 0) diffs.push(d);
  }
  const sortedDiffs = diffs.slice().sort((a, b) => a - b);
  const step = sortedDiffs.length ? sortedDiffs[Math.floor(sortedDiffs.length / 2)]! : 0;
  const gapThreshold = step > 0 ? step * 2.5 : 0;
  // 生产图表应传明确市场类型：24/7 市场即使缺数也按自然日；会话市场即使
  // 当前截断窗口没有休市缺口，也不能在北京时间零点误重置。auto 仅保留给旧调用方。
  const hasSessionGaps = marketMode === 'session'
    || (marketMode === 'auto' && gapThreshold > 0 && diffs.some((d) => d > gapThreshold));
  const out: FourBarCountState[] = [];
  let prevKey = '';
  let count = 0;
  let prevTime = Number.NaN;
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    if (!bar || !Number.isFinite(bar.time)) continue;
    const key = fourBarPeriodKey(bar.time, mode);
    const gapReset = mode === 'day' && hasSessionGaps && Number.isFinite(prevTime) && (bar.time - prevTime) > gapThreshold;
    if (i === 0 && seed && seed.firstCount > 0) {
      // 滚动窗口左缘与上一窗重叠时，续接同一根K的旧序号，避免整体编号漂移。
      count = seed.firstCount;
      prevKey = seed.firstPeriodKey || key;
    } else {
      const shouldReset = mode === 'day' && hasSessionGaps
        ? (!Number.isFinite(prevTime) || gapReset)
        : (key !== prevKey);
      if (shouldReset) {
        prevKey = key;
        count = 0;
      }
      count += 1;
    }
    prevTime = bar.time;
    out.push({ index: i, count, periodKey: prevKey, time: bar.time });
  }
  return out;
}

function isLightBackground(color: unknown): boolean {
  const value = String(color || '').trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex) {
    const r = parseInt(hex.slice(0, 2), 16), g = parseInt(hex.slice(2, 4), 16), b = parseInt(hex.slice(4, 6), 16);
    return (r * 299 + g * 587 + b * 114) / 1000 > 150;
  }
  return false;
}

/** 注册只读覆盖层。Overlay API 与现有仓位 R:R 标注、黑白蜡烛描边插件一致，稳定且不污染指标/画线列表。 */
export function registerFourBarNumberOverlay(
  chart: Chart,
  getTimeframe: () => string,
  isEnabled: () => boolean,
  getMarketMode: () => FourBarMarketMode = () => 'auto',
): void {
  if (registeredCharts.has(chart)) return;
  registeredCharts.add(chart);
  let cacheKey = '';
  let cacheMarks: FourBarMark[] = [];
  let cacheStates: FourBarCountState[] = [];
  let cacheBasis = '';
  const plugin: OverlayPlugin = {
    descriptor: { id: FOUR_BAR_OVERLAY_ID, name: '每4根计数', layer: 'overlay' },
    render(ctx, context) {
      if (!isEnabled()) return;
      const bars = (context.data || []) as OHLCBar[];
      if (!bars || bars.length === 0) return;
      const tf = getTimeframe();
      const marketMode = getMarketMode();
      // close tick 与计数无关；只对时间结构做轻量指纹，同时覆盖中间历史时间修正。
      let timeHash = 0;
      for (let i = 0; i < bars.length; i += 1) {
        const t = Number(bars[i]?.time || 0);
        timeHash = Math.imul(timeHash, 31) + Math.trunc(t % 2_147_483_647) | 0;
      }
      const key = `${tf}|${marketMode}|${bars.length}|${timeHash}`;
      if (key !== cacheKey) {
        const basis = `${tf}|${marketMode}`;
        const firstTime = Number(bars[0]?.time);
        const previousFirst = basis === cacheBasis ? cacheStates.find((x) => x.time === firstTime) : undefined;
        const seed = previousFirst ? { firstCount: previousFirst.count, firstPeriodKey: previousFirst.periodKey } : undefined;
        cacheStates = computeFourBarCountStates(bars, tf, marketMode, seed);
        cacheMarks = cacheStates.filter((x) => x.count % 4 === 0);
        cacheBasis = basis;
        cacheKey = key;
      }
      if (cacheMarks.length === 0) return;
      const viewport = context.viewport;
      const rect = viewport.chartRect;
      if (!(rect.width > 0 && rect.height > 0)) return;
      const from = Math.max(0, Math.floor(viewport.visibleRange.from) - 1);
      const to = Math.min(bars.length - 1, Math.ceil(viewport.visibleRange.to) + 1);
      const light = isLightBackground(context.theme?.background);
      const family = '"Segoe UI", "Microsoft YaHei", system-ui, sans-serif';

      ctx.save();
      ctx.beginPath();
      ctx.rect(rect.x, rect.y, rect.width, rect.height);
      ctx.clip();
      ctx.setLineDash([]);
      ctx.font = `700 11px ${family}`;
      ctx.fillStyle = light ? '#111827' : '#e5e7eb';
      ctx.globalAlpha = light ? 0.92 : 0.82;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      let lastX = Number.NEGATIVE_INFINITY;
      for (const mark of cacheMarks) {
        if (mark.index < from || mark.index > to) continue;
        const bar = bars[mark.index];
        if (!bar) continue;
        const x = barIndexToX(mark.index, viewport);
        if (!Number.isFinite(x) || x < rect.x - 2 || x > rect.x + rect.width + 2) continue;
        // 极端缩小时避免数字彼此叠在一起；正常看盘缩放下每第 4 根都显示。
        if (x - lastX < 13) continue;
        const lowY = priceToY(bar.low, viewport);
        if (!Number.isFinite(lowY)) continue;
        const y = Math.min(rect.y + rect.height - 2, lowY + 14);
        ctx.fillText(String(mark.count), Math.round(x), Math.round(y));
        lastX = x;
      }
      ctx.restore();
    },
  };
  chart.plugins.register({ kind: 'overlay', plugin });
}
