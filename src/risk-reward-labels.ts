/**
 * 多头 / 空头仓位（原生 riskReward）精简标注：
 * - 默认关闭库自带的四条长文字（Long/Short · Qty · Target · Stop · Outcome），只保留一个小型 R:R 标签；
 * - R:R 标签由覆盖层插件画在入场线旁边，拖动止盈线改变盈亏比时会跟着更新；
 * - 如果用户在设置里手动重新勾选「显示标签」，则显示完整原生标签，本插件不重复画；
 * - 旧版本保存的仓位画线会做一次迁移：把 showLabels 改为 false，之后手动改回 true 也会被保留。
 */
import type { Chart, DrawingState, OverlayPlugin, OverlayRenderContext, ViewportState } from '@tradecanvas/chart';

type Bag = Record<string, unknown>;
type TimePoint = { time: number };

export interface RiskRewardLike {
  type?: string;
  options?: Bag;
}

const MIGRATION_PREFIX = 'trade-review-desk:risk-reward-r-only-v1:';
const PLUGIN_ID = 'trade-review-desk-risk-reward-r-label';
const registeredCharts = new WeakSet<Chart>();

function readMigration(scope: string): boolean {
  try { return localStorage.getItem(MIGRATION_PREFIX + scope) === '1'; } catch { return false; }
}

function writeMigration(scope: string): void {
  try { localStorage.setItem(MIGRATION_PREFIX + scope, '1'); } catch { /* ignore */ }
}

/** 把旧版仓位画线的 showLabels 改成 false（每个存储范围只迁移一次，尊重之后用户手动开启的完整标签）。 */
export function migrateRiskRewardDrawings<T extends RiskRewardLike>(drawings: readonly T[], scope: string): { drawings: T[]; changed: boolean } {
  if (readMigration(scope)) return { drawings: drawings.slice(), changed: false };
  let changed = false;
  const next = drawings.map((drawing) => {
    if (drawing.type !== 'riskReward') return drawing;
    const options = drawing.options && typeof drawing.options === 'object' ? drawing.options : {};
    if (options.showLabels === false) return drawing;
    changed = true;
    return { ...drawing, options: { ...options, showLabels: false } } as T;
  });
  writeMigration(scope);
  return { drawings: next, changed };
}

/** 已在图表里的仓位画线迁移（复盘台恢复存档后调用）；返回是否有改动，方便立刻回写布局。 */
export function migrateChartRiskRewards(chart: Chart, scope: string): boolean {
  if (readMigration(scope)) return false;
  let changed = false;
  try {
    const drawings = chart.getDrawings() as unknown as Array<{ id: string; type: string; options?: Bag }>;
    for (const drawing of drawings) {
      if (drawing.type !== 'riskReward') continue;
      if (drawing.options?.showLabels === false) continue;
      try {
        const ok = chart.updateDrawing(drawing.id, { options: { ...(drawing.options || {}), showLabels: false } as never });
        if (ok) changed = true;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  writeMigration(scope);
  return changed;
}

function timestampToBarIndex(time: number, data: readonly TimePoint[]): number {
  const n = data.length;
  if (n === 0) return -1;
  const first = data[0].time;
  const last = data[n - 1].time;
  if (time <= first || time >= last) {
    if (time === first) return 0;
    if (time === last) return n - 1;
    if (time < first) {
      const m = Math.min(n - 1, 100);
      if (m < 1) return 0;
      const avg = (data[m].time - first) / m;
      const step = avg > 0 ? avg : 0;
      return step > 0 ? (time - first) / step : 0;
    }
    const start = Math.max(1, n - 20);
    const gaps: number[] = [];
    for (let i = start; i < n; i++) gaps.push(data[i].time - data[i - 1].time);
    gaps.sort((a, b) => a - b);
    const step = gaps.length > 0 ? Math.max(0, gaps[gaps.length >> 1]) : 0;
    return step > 0 ? n - 1 + (time - last) / step : n - 1;
  }
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (data[mid].time === time) return mid;
    if (data[mid].time < time) lo = mid + 1;
    else hi = mid - 1;
  }
  if (lo >= n) return n - 1;
  if (hi < 0) return 0;
  const a = data[hi].time;
  const b = data[lo].time;
  return hi + (b === a ? 0 : (time - a) / (b - a));
}

type OverlayViewport = ViewportState & { data?: readonly TimePoint[]; numberLocale?: string };

function timeToX(time: number, vp: OverlayViewport): number {
  const data = vp.data || [];
  const index = data.length > 0 ? timestampToBarIndex(time, data) : time;
  return index * (vp.barWidth + vp.barSpacing) - vp.offset + vp.chartRect.x + vp.barWidth / 2;
}

function priceToY(price: number, vp: OverlayViewport): number {
  const { min, max } = vp.priceRange;
  const { y, height } = vp.chartRect;
  let ratio: number;
  if (vp.logScale && min > 0 && max > 0) {
    const lo = Math.log(min);
    const span = Math.log(max) - lo;
    if (span === 0) return y + height / 2;
    ratio = (Math.log(Math.max(price, 2 ** -52)) - lo) / span;
  } else {
    const span = max - min;
    if (span === 0) return y + height / 2;
    ratio = (price - min) / span;
  }
  return y + height * (vp.invertScale ? ratio : 1 - ratio);
}

function isLightTheme(theme: OverlayRenderContext['theme']): boolean {
  if (/light/i.test(String(theme.name || ''))) return true;
  const bg = String(theme.background || '').trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(bg)?.[1];
  if (hex) {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return (r * 299 + g * 587 + b * 114) / 1000 > 150;
  }
  return false;
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, w, h, rr);
  else {
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }
}

function drawCompactLabels(ctx: CanvasRenderingContext2D, context: OverlayRenderContext, drawings: readonly DrawingState[]): void {
  // OverlayRenderContext 把显示数据放在 context.data（viewport 里没有 data），映射时间→X 必须带上它
  const vp = { ...context.viewport, data: context.data } as OverlayViewport;
  const { chartRect } = vp;
  const plotLeft = chartRect.x;
  const plotRight = chartRect.x + chartRect.width;
  const plotTop = chartRect.y;
  const plotBottom = chartRect.y + chartRect.height;
  if (!(plotRight > plotLeft && plotBottom > plotTop)) return;
  const theme = context.theme;
  const light = isLightTheme(theme);
  const family = theme.font?.family || 'sans-serif';
  const size = Math.max(10, Math.min(12, Math.round(theme.font?.sizeSmall ?? 10) + 1));
  const font = `600 ${size}px ${family}`;
  const locale = vp.numberLocale || 'en-US';
  const padX = 6;
  const pillH = 18;

  ctx.save();
  ctx.setLineDash([]);
  for (const drawing of drawings) {
    const d = drawing as unknown as {
      type?: string; visible?: boolean; anchors?: Array<{ time?: number; price?: number }>;
      options?: { rewardRatio?: number; showLabels?: boolean }; style?: { color?: string; lineWidth?: number };
    };
    // showLabels=true 时交给原生完整标签，本插件不重复绘制
    if (d.type !== 'riskReward' || d.visible === false || d.options?.showLabels !== false) continue;
    const entry = d.anchors?.[0];
    const stop = d.anchors?.[1];
    if (!entry || !stop || !Number.isFinite(entry.time) || !Number.isFinite(entry.price) || !Number.isFinite(stop.time)) continue;
    const entryX = timeToX(Number(entry.time), vp);
    const stopX = timeToX(Number(stop.time), vp);
    const spanLeft = Math.min(entryX, stopX);
    const spanWidth = Math.max(Math.abs(stopX - entryX), 40);
    if (spanLeft + spanWidth < plotLeft || spanLeft > plotRight) continue;
    const entryY = priceToY(Number(entry.price), vp);
    if (!Number.isFinite(entryY)) continue;
    const rawRatio = Number(d.options?.rewardRatio);
    const ratio = Number.isFinite(rawRatio) && rawRatio > 0 ? rawRatio : 2;
    const text = `R:R ${ratio.toLocaleString(locale, { maximumFractionDigits: 2 })}`;
    ctx.font = font;
    const textW = Math.ceil(ctx.measureText(text).width);
    const pillW = textW + padX * 2;
    // 紧凑标签贴近入场锚点；尽量放在入场线上方，避免盖住仓位内部的 K 线
    let x = entryX + 10;
    if (x + pillW > plotRight - 4) x = entryX - pillW - 10;
    x = Math.min(Math.max(x, plotLeft + 4), Math.max(plotLeft + 4, plotRight - pillW - 4));
    let y = entryY - pillH - 6;
    if (y < plotTop + 2) y = entryY + 6;
    y = Math.min(Math.max(y, plotTop + 2), Math.max(plotTop + 2, plotBottom - pillH - 2));
    const color = typeof d.style?.color === 'string' && d.style.color ? d.style.color : (theme.lineColor || '#4c8dff');
    const px = Math.round(x);
    const py = Math.round(y);
    ctx.save();
    roundRectPath(ctx, px + 0.5, py + 0.5, pillW, pillH, 5);
    ctx.fillStyle = light ? 'rgba(255, 255, 255, 0.93)' : 'rgba(13, 19, 30, 0.86)';
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = theme.text || (light ? '#1b2433' : '#e7ecf5');
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, px + padX, py + pillH / 2 + 0.5);
    ctx.restore();
  }
  ctx.restore();
}

/** 在图表上注册一个覆盖层：为只保留 R:R 的仓位画线绘制紧凑标签。 */
export function registerRiskRewardRLabels(chart: Chart): void {
  if (registeredCharts.has(chart)) return;
  try {
    registeredCharts.add(chart);
    const plugin: OverlayPlugin = {
      descriptor: { id: PLUGIN_ID, name: '仓位 R:R 标注', layer: 'overlay' },
      render(ctx, context) {
        let drawings: DrawingState[] = [];
        try { drawings = chart.getDrawings(); } catch { return; }
        if (drawings.length === 0) return;
        drawCompactLabels(ctx, context, drawings);
      },
    };
    chart.plugins.register({ kind: 'overlay', plugin });
  } catch { /* 插件 API 不可用时退回原生标签，不影响画线 */ }
}
