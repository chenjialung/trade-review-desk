/**
 * 黑白 K 线的「TV 空心蜡烛」描边。
 *
 * 模仿 TradingView 的 Hollow Candles + 黑白配色：
 * - 阳线（close >= open）是空心白蜡烛：白色实体 + 黑色细边框，影线为黑色；
 * - 阴线（close < open）是实心黑蜡烛（颜色由主样式设置，这里不重画）。
 *
 * 引擎自带的 CandlestickRenderer 只做纯色填充、没有描边样式键，所以由本插件在 main 层
 * （K 线画完、画线之前）用与引擎 pixelGrid 完全一致的设备像素列算法，给阳线实体内侧
 * 画 1 条干净的黑色细框。直接按设备像素整数坐标填充四条边，不做抗锯齿加粗，
 * 所以看起来是 TV 那种利落的细边，而不是发粗的“黑框套黑框”。
 *
 * 注意：overlay 渲染上下文的 viewport 是 viewport.getState()，不含 data；
 * 当前显示的 K 线必须通过 context.data 读取。
 */
import type { Chart, OverlayPlugin, OverlayRenderContext, ViewportState } from '@tradecanvas/chart';

const PLUGIN_ID = 'trade-review-desk:monochrome-candle-outline';
const BORDER_COLOR = '#000000';
const PIXEL_ROUNDING = 0.5037;
const registered = new WeakSet<Chart>();

type Bar = { time?: number; open: number; close: number; high: number; low: number };

function toPixel(value: number): number {
  return Math.floor(value + PIXEL_ROUNDING);
}

function priceToY(price: number, vp: ViewportState): number {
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

/** 与 @tradecanvas/core pixelGrid.barColumns 相同的柱体/影线宽度换算（设备像素）。 */
function columnsFor(barWidth: number, ratio: number): { body: number; wick: number } {
  const wick = Math.max(1, Math.floor(ratio));
  let body = Math.max(wick, Math.round(barWidth * ratio));
  if ((body - wick) % 2 !== 0) body -= 1;
  return { body: Math.max(body, wick), wick };
}

/**
 * 注册黑白 K 线空心蜡烛描边插件。
 * @param isActive 黑白模式是否开启（每帧读取）
 */
export function registerMonochromeCandleOutline(chart: Chart, isActive: () => boolean): void {
  if (registered.has(chart)) return;
  registered.add(chart);
  const plugin: OverlayPlugin = {
    descriptor: { id: PLUGIN_ID, name: '黑白 K 线描边', layer: 'main' },
    render(ctx, context: OverlayRenderContext) {
      if (!isActive()) return;
      const vp = context.viewport as ViewportState;
      const data = context.data as readonly Bar[] | undefined;
      if (!data || data.length === 0) return;
      const { chartRect, visibleRange } = vp;
      if (chartRect.width <= 0 || chartRect.height <= 0) return;
      const barWidth = vp.barWidth;
      if (!Number.isFinite(barWidth) || barWidth <= 0) return;

      const transform = ctx.getTransform();
      const ratio = Number.isFinite(transform.a) && transform.a > 0 ? transform.a : 1;
      const offsetX = transform.e;
      const offsetY = transform.f;
      const cols = columnsFor(barWidth, ratio);
      const bodyDev = cols.body;
      const wickDev = cols.wick;
      // 约 0.8 CSS px 的整数设备像素线宽：DPR 1/1.25/1.5 → 1px，DPR 2 → 2px，清晰又不发粗
      const borderDev = Math.max(1, Math.round(ratio * 0.8));
      const step = barWidth + vp.barSpacing;
      const base = -vp.offset + chartRect.x + barWidth / 2;

      const from = Math.max(0, Math.floor(visibleRange.from));
      const to = Math.min(data.length - 1, Math.ceil(visibleRange.to));
      if (to < from) return;

      ctx.save();
      // 用设备像素整数坐标绘制，保证每条边都是干净的 1px 实线
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const border = Math.min(borderDev, Math.floor(bodyDev / 2));
      for (let i = from; i <= to; i++) {
        const bar = data[i];
        if (!bar) continue;
        // 只给阳线（上涨）的空心白蜡烛画边框；阴线由引擎填成实心黑
        if (bar.close < bar.open) continue;
        const bodyLeft = toPixel((i * step + base) * ratio + offsetX - bodyDev / 2);
        const yOpen = toPixel(priceToY(bar.open, vp) * ratio + offsetY);
        const yClose = toPixel(priceToY(bar.close, vp) * ratio + offsetY);
        const top = Math.min(yOpen, yClose);
        const height = Math.max(Math.abs(yClose - yOpen), wickDev);
        if (border <= 0) continue;
        // 先把实体内部涂成纯白（引擎已填过白，这里防止主题色透出来）
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(bodyLeft + border, top + border, Math.max(0, bodyDev - border * 2), Math.max(0, height - border * 2));
        // 四条边用设备像素实心矩形拼出清晰细框
        ctx.fillStyle = BORDER_COLOR;
        ctx.fillRect(bodyLeft, top, bodyDev, Math.min(border, height)); // 上边
        ctx.fillRect(bodyLeft, top + height - Math.min(border, height), bodyDev, Math.min(border, height)); // 下边
        ctx.fillRect(bodyLeft, top, border, height); // 左边
        ctx.fillRect(bodyLeft + bodyDev - border, top, border, height); // 右边
      }
      ctx.restore();
    },
  };
  try {
    chart.plugins.register({ kind: 'overlay', plugin });
  } catch { /* ignore */ }
}
