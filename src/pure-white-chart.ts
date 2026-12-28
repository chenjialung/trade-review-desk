/**
 * 浅色模式「纯白背景」图表表面（实时看盘 + 历史复盘主图共用）。
 *
 * 只改画布/分隔线/网格/轴线的底色与线条：TradeCanvas 自带 light 主题的纸感米色 #fbfaf6 换成纯白 #ffffff，
 * 暖灰/米色网格换成很淡的中性冷灰。**不改 K 线颜色、影线、成交量、EMA、最新价标签**——涨跌蜡烛仍用库自带
 * 的浅色主题原配色；黑白 K 线仍由 live-panel 的 monochrome 模式负责。
 */
import type { Chart } from '@tradecanvas/chart';

export const PURE_WHITE_CHART_OVERRIDES = {
  'background.color': '#ffffff',
  'panes.background': '#ffffff',
  'panes.separatorColor': '#e6ecf3',
  'grid.horizontal.color': '#edf1f6',
  'grid.vertical.color': '#edf1f6',
  'axis.price.lineColor': '#dfe6ef',
  'axis.time.lineColor': '#dfe6ef',
  'crosshair.horizontal.color': '#9aa9bd',
  'crosshair.vertical.color': '#8fa1b8',
} as const;

export const PURE_WHITE_STYLE_KEYS = Object.keys(PURE_WHITE_CHART_OVERRIDES) as Array<keyof typeof PURE_WHITE_CHART_OVERRIDES>;

/** 应用（enabled=true）或撤销（enabled=false）纯白背景覆盖。 */
export function applyPureWhiteChartStyle(chart: Chart | null | undefined, enabled: boolean): void {
  if (!chart) return;
  try {
    if (enabled) {
      chart.applyOverrides(PURE_WHITE_CHART_OVERRIDES as unknown as Parameters<Chart['applyOverrides']>[0], { layer: 'host' });
    } else {
      chart.resetOverrides(PURE_WHITE_STYLE_KEYS as unknown as Parameters<Chart['resetOverrides']>[0], { layer: 'host' });
    }
  } catch { /* 只是外观，失败不影响行情与画线 */ }
}
