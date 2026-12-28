import type { DrawingToolType } from '@tradecanvas/chart';

/** 左侧工具栏里可直接选的工具（select 表示十字光标/选择对象）。 */
export type ToolId = 'select' | DrawingToolType;

export interface ToolMeta {
  id: ToolId;
  /** 中文名 */
  label: string;
  /** 悬停提示（含快捷键与操作提示） */
  title: string;
  /** 用几个锚点（选中的提示文字用；自由手/文本另有说明） */
  hint: string;
  /** 当前使用快捷键（可写多个，如 'Alt+T'） */
  shortcut?: string;
  /** 24x24 SVG 内部的图形（stroke=currentColor，由按钮统一包裹） */
  icon: string;
}

const icons: Record<string, string> = {
  select: '<path d="M5 3.5l6 16 2.3-6.2L19.5 11z" />',
  trendLine: '<path d="M4.5 18.5L19.5 5.5" /><circle cx="4.5" cy="18.5" r="1.8" fill="currentColor" stroke="none" /><circle cx="19.5" cy="5.5" r="1.8" fill="currentColor" stroke="none" />',
  ray: '<path d="M5 18L19.5 6.5" /><circle cx="5" cy="18" r="1.8" fill="currentColor" stroke="none" /><path d="M14.5 6.5l5 0 0 5" />',
  extendedLine: '<path d="M3.5 19L20.5 5.5" /><path d="M9 15l6-5" opacity="0.6" /><circle cx="9.5" cy="14.5" r="1.6" fill="currentColor" stroke="none" /><circle cx="14.5" cy="10.5" r="1.6" fill="currentColor" stroke="none" />',
  horizontalLine: '<path d="M3.5 12h17" /><circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />',
  horizontalRay: '<path d="M5 12h15" /><circle cx="5" cy="12" r="2" fill="currentColor" stroke="none" /><path d="M16 8.5l4.5 3.5-4.5 3.5" />',
  verticalLine: '<path d="M12 3.5v17" /><path d="M8 8.5h8M8 15.5h8" opacity="0.55" stroke-width="1.2" />',
  parallelChannel: '<path d="M5 8.5l15 4.5" /><path d="M4 17l15 3.5" opacity="0.85" /><path d="M5 8.5L4 17" opacity="0.45" stroke-dasharray="2 2.4" />',
  regressionChannel: '<path d="M4 15l5.5-3.5L15 9l5-3" /><path d="M4.5 19.5L9.5 16l5 1 4.5-4" opacity="0.55" /><path d="M3.5 12l6-2.5 5 1.5L20 7" opacity="0.35" stroke-dasharray="2 2.4" />',
  fibChannel: '<path d="M4 18l15-6" /><path d="M4 13.5l15-6" opacity="0.65" /><path d="M4 9l15-6" opacity="0.4" /><path d="M4 9v9" opacity="0.45" />',
  rectangle: '<rect x="4" y="6" width="16" height="12" rx="1.2" /><circle cx="4" cy="6" r="1.5" fill="currentColor" stroke="none" /><circle cx="20" cy="18" r="1.5" fill="currentColor" stroke="none" />',
  rotatedRectangle: '<path d="M8.5 6.5l11 3-2.5 9-11-3z" /><circle cx="8.5" cy="6.5" r="1.5" fill="currentColor" stroke="none" /><circle cx="17" cy="15.5" r="1.5" fill="currentColor" stroke="none" />',
  ellipse: '<ellipse cx="12" cy="12" rx="8.5" ry="5.5" /><circle cx="3.5" cy="12" r="1.4" fill="currentColor" stroke="none" /><circle cx="20.5" cy="12" r="1.4" fill="currentColor" stroke="none" />',
  triangle: '<path d="M4 18L12 5l8 13z" />',
  circle: '<circle cx="12" cy="12" r="8" /><circle cx="12" cy="4" r="1.5" fill="currentColor" stroke="none" />',
  text: '<path d="M5.5 7V5.5h13V7" /><path d="M12 5.5v13" /><path d="M9 18.5h6" />',
  arrow: '<path d="M5 19L19 5" /><path d="M12.5 5H19v6.5" />',
  note: '<path d="M5 5h14v10.5L14.5 20H5z" /><path d="M14 20v-4.5h5" /><path d="M8 9h8M8 12.5h5" opacity="0.7" />',
  callout: '<path d="M4 5h16v11H11l-3.5 3.5V16H4z" /><path d="M8 9.5h8M8 12.5h5" opacity="0.7" />',
  priceLabel: '<path d="M3.5 12h8" /><rect x="11.5" y="8" width="9.5" height="8" rx="2" /><path d="M14 12h4" />',
  flag: '<path d="M6.5 20V4.5" /><path d="M6.5 5h11l-2.5 4 2.5 4h-11" />',
  arrowMark: '<path d="M12 20V6" /><path d="M6.5 11L12 5.5 17.5 11" />',
  signpost: '<path d="M12 20V4.5" /><path d="M5 7h12l2.5 3-2.5 3H5z" opacity="0.85" />',
  brush: '<path d="M5 18c2.5-.5 3.5-2.5 4-4.5L16 6.5c1-1 2.5-1 3.5 0s1 2.5 0 3.5L12.5 17c-2 .5-4 1.5-4.5 4z" /><path d="M13.5 9.5l3 3" opacity="0.6" />',
  highlighter: '<path d="M5 17l8.5-11 4 3L9 20H5z" /><path d="M8 20h11" opacity="0.5" />',
  path: '<path d="M4 18l5-7 4 3 7-9" /><circle cx="4" cy="18" r="1.6" fill="currentColor" stroke="none" /><circle cx="9" cy="11" r="1.6" fill="currentColor" stroke="none" /><circle cx="13" cy="14" r="1.6" fill="currentColor" stroke="none" /><circle cx="20" cy="5" r="1.6" fill="currentColor" stroke="none" />',
  measure: '<path d="M4 16L16 4l4 4L8 20z" /><path d="M8 12l2 2M11 9l2 2M14 6l2 2" />',
  priceRange: '<path d="M4 8h16M4 16h16" /><path d="M7 8v8M17 8v8" opacity="0.6" /><path d="M12 9.5v5" />',
  dateRange: '<path d="M6 4v16M18 4v16" /><path d="M7.5 12h9" /><path d="M7.5 9.5l-2 2.5 2 2.5M16.5 9.5l2 2.5-2 2.5" />',
  // 多空仓位：图标参照 TradingView 的「多头仓位 / 空头仓位」——左侧两个圆形锚点、三条水平线、中间带 L / S 标签
  longPosition:
    '<circle cx="4.2" cy="6.8" r="1.7" fill="none" /><circle cx="4.2" cy="17.2" r="1.7" fill="none" />' +
    '<path d="M4.2 6.8h15.5" /><path d="M10.5 12h9.2" /><path d="M4.2 17.2h15.5" />' +
    '<path d="M7.3 9.2v3.4h2.6" stroke-width="1.5" />',
  shortPosition:
    '<circle cx="4.2" cy="6.8" r="1.7" fill="none" /><circle cx="4.2" cy="17.2" r="1.7" fill="none" />' +
    '<path d="M4.2 6.8h15.5" /><path d="M10.5 12h9.2" /><path d="M4.2 17.2h15.5" />' +
    '<path d="M10.6 9.4c-.2 1.1-1 1.6-2 1.8M8.6 11.2c1 0 1.8.6 2 1.8" stroke-width="1.5" />',
  // 斐波那契系列：图标参照 TradingView 的横线+端点样式
  fibRetracement: '<path d="M4.5 5.5h15" /><path d="M4.5 9.5h15" /><path d="M4.5 13.5h15" /><path d="M4.5 17.5h15" opacity="0.7" /><circle cx="17.5" cy="9.5" r="1.8" fill="currentColor" stroke="none" /><circle cx="6" cy="17.5" r="1.8" fill="currentColor" stroke="none" />',
  fibExtension: '<path d="M4.5 6h15" /><path d="M4.5 10h10" /><path d="M4.5 14h15" /><path d="M4.5 18h10" opacity="0.7" /><path d="M12 6v12" opacity="0.5" /><circle cx="4.5" cy="6" r="1.6" fill="currentColor" stroke="none" /><circle cx="4.5" cy="14" r="1.6" fill="currentColor" stroke="none" /><circle cx="14.5" cy="10" r="1.6" fill="currentColor" stroke="none" />',
  fibTimeZones: '<path d="M6.5 4.5v15" /><path d="M10.5 4.5v15" opacity="0.85" /><path d="M15 4.5v15" opacity="0.65" /><path d="M19.5 4.5v15" opacity="0.45" /><path d="M4 19.5h17" opacity="0.6" />',
  fibSpeedResistanceFan: '<path d="M4 19L19 5" /><path d="M4 19L19 10" opacity="0.75" /><path d="M4 19L19 15" opacity="0.6" /><path d="M4 19L12 5" opacity="0.55" /><path d="M4 19L7 5" opacity="0.4" /><circle cx="4" cy="19" r="1.6" fill="currentColor" stroke="none" />',
  fibArcs: '<path d="M5 19a14 14 0 0014-14" fill="none" /><path d="M6 19a10 10 0 0010-10" opacity="0.75" fill="none" /><path d="M7 19a6 6 0 006-6" opacity="0.55" fill="none" /><circle cx="5" cy="19" r="1.6" fill="currentColor" stroke="none" />',
  fibCircles: '<circle cx="12" cy="12" r="8.5" opacity="0.55" /><circle cx="12" cy="12" r="5.8" opacity="0.75" /><circle cx="12" cy="12" r="3.2" /><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />',
  fibSpiral: '<path d="M12 12c0-2 2-3 4-2s3 4 2 7-5 5-9 4-6-5-5-9 6-9 12-8 10 6 9 13" fill="none" />',
  fibWedge: '<path d="M4 19L19 5" /><path d="M4 19L19 10" opacity="0.7" /><path d="M4 19L12 5" opacity="0.55" /><path d="M4 19L19 15" opacity="0.45" />',
  // 江恩角度线与江恩箱
  gannFan: '<path d="M4.5 19.5L20 4.5" /><path d="M4.5 19.5L20 9" opacity="0.75" /><path d="M4.5 19.5L15 4.5" opacity="0.65" /><path d="M4.5 19.5L20 14.5" opacity="0.55" /><path d="M4.5 19.5L9 4.5" opacity="0.45" /><circle cx="4.5" cy="19.5" r="1.7" fill="currentColor" stroke="none" />',
  gannBox: '<rect x="4" y="4.5" width="16" height="15" rx="1" /><path d="M4 12h16" opacity="0.6" /><path d="M12 4.5v15" opacity="0.6" /><path d="M4 19.5L20 4.5" opacity="0.55" /><path d="M4 11l8-7M12 19.5l8-8" opacity="0.4" />',
};

function meta(id: ToolId, label: string, hint: string, shortcut?: string): ToolMeta {
  const key = shortcut ? `（${shortcut}）` : '';
  return { id, label, title: `${label}${key} · ${hint}`, hint: `${label}：${hint}`, shortcut, icon: icons[id] ?? '<circle cx="12" cy="12" r="6" />' };
}

/** “线条”组：就像 TV 左侧栏里那一组画线工具。 */
export const LINE_TOOLS: readonly ToolMeta[] = [
  meta('select', '十字光标', '滚轮缩放 · 拖拽平移 · 点击选中画线', 'Esc'),
  meta('trendLine', '直线（趋势线）', '依次点两个锚点', 'Alt+T'),
  meta('ray', '射线', '点起点与方向点，向右侧无限延伸'),
  meta('extendedLine', '延长线', '点两个点，向两端无限延伸'),
  meta('horizontalLine', '水平线', '在某个价位点一下'),
  meta('horizontalRay', '水平射线', '点一下，向右延伸的水平线'),
  meta('verticalLine', '垂直线', '在某根 K 线的时间点一下'),
];

/** “斐波那契”组：只保留最常用的回撤与扩展两个（其余衍生工具已按要求移出）。 */
export const FIB_TOOLS: readonly ToolMeta[] = [
  meta('fibRetracement', '斐波那契回撤', '依次点波段高点和低点，自动画出 0 / 0.236 / 0.382 / 0.5 / 0.618 / 0.786 / 1 水平位', 'Alt+F'),
  meta('fibExtension', '斐波那契扩展', '点 3 个点（起点、高点、低点）生成 0.618 / 1 / 1.618 等扩展目标'),
];

/** “预测”组：TV 里的多头仓位 / 空头仓位（做多、做空的盈亏比测量工具）。 */
export const PREDICTION_TOOLS: readonly ToolMeta[] = [
  meta('longPosition', '多头仓位', '做多计划：先点入场价，再点止损价；止盈按 1:2 盈损比自动画出，拖右端调时长、拖止盈/止损线改价格'),
  meta('shortPosition', '空头仓位', '做空计划：先点入场价，再点止损价（止损在入场上方）；止盈按 1:2 盈损比自动画出，可拖拽调整'),
];

/** “通道与形态”组：平行通道、矩形箱体等（fibChannel 已随斐波那契衍生工具一并移出）。 */
export const CHANNEL_TOOLS: readonly ToolMeta[] = [
  meta('parallelChannel', '平行通道', '点 3 个点定出两条平行边', 'Alt+P'),
  meta('regressionChannel', '回归通道', '点 2 个点，自动拟合回归通道'),
  meta('rectangle', '矩形（箱体）', '点两个对角锚点', 'Alt+R'),
  meta('rotatedRectangle', '旋转矩形', '点 3 个点定出倾斜的箱体'),
  meta('ellipse', '椭圆', '点两个对角'),
  meta('triangle', '三角形', '点 3 个点'),
  meta('circle', '圆', '点两个点'),
];

/** “标注”组：文字、箭头、备注。 */
export const ANNOTATION_TOOLS: readonly ToolMeta[] = [
  meta('text', '文本', '在图上点一下并输入文字', 'Alt+X'),
  meta('arrow', '箭头', '点起点与终点'),
  meta('note', '备注', '在图上点一下放一个备注'),
  meta('callout', '标注框', '点两个点放一个带引出线的标注'),
  meta('priceLabel', '价格标签', '在某价位点一下显示价格标签'),
  meta('flag', '旗标', '点一下放一个旗标'),
  meta('arrowMark', '箭头标记', '点一下放一个方向箭头'),
  meta('signpost', '路牌', '点一下放一个路牌'),
];

/** “测量与自由手”组：画笔、测量等。 */
export const FREEHAND_TOOLS: readonly ToolMeta[] = [
  meta('brush', '画笔', '按住鼠标自由绘制'),
  meta('highlighter', '高亮笔', '按住鼠标画半透明高亮'),
  meta('path', '折线 / 路径', '依次点击多个点，双击或回车完成'),
  meta('measure', '测量', '点起点与终点，显示价格差、百分比与 K 线数', 'Alt+M'),
  meta('priceRange', '价格区间', '点两个点，标记价格区间高度'),
  meta('dateRange', '日期区间', '点两个点，标记时间区间长度'),
];

/** 全部允许的工具 id（按界面顺序）。 */
export const ALL_TOOLS: readonly ToolMeta[] = [
  ...LINE_TOOLS,
  ...FIB_TOOLS,
  ...PREDICTION_TOOLS,
  ...CHANNEL_TOOLS,
  ...ANNOTATION_TOOLS,
  ...FREEHAND_TOOLS,
];

export const TOOL_MAP: Record<string, ToolMeta> = Object.fromEntries(
  ALL_TOOLS.map((t) => [t.id, t]),
);

/**
 * 传给 TradeCanvas `features.drawingTools` 的白名单（不包含 select）。
 * longPosition / shortPosition 是本应用在原生 riskReward 工具上包的一层，内部仍用 riskReward 绘制。
 */
export const DRAWING_TOOL_IDS: DrawingToolType[] = ALL_TOOLS
  .map((t) => t.id)
  .filter((id): id is DrawingToolType => id !== 'select' && id !== 'longPosition' && id !== 'shortPosition');
/** 多 / 空仓位共用原生 riskReward，需要显式放进 `features.drawingTools` 白名单。 */
DRAWING_TOOL_IDS.push('riskReward');

/** 本应用允许出现在图表里的全部绘制工具类型（不含别名）。 */
export const ALLOWED_CHART_TOOL_TYPES: readonly DrawingToolType[] = DRAWING_TOOL_IDS;

/** 本应用在原生工具上包出来的“别名工具” → 实际传给 TradeCanvas 的绘制类型。 */
export const TOOL_ALIAS: Partial<Record<ToolId, DrawingToolType>> = {
  longPosition: 'riskReward',
  shortPosition: 'riskReward',
};

/** 把界面上的工具 id 解析成 TradeCanvas 真正能画的工具类型。 */
export function resolveToolType(id: ToolId): DrawingToolType | null {
  if (id === 'select') return null;
  return (TOOL_ALIAS[id] ?? id) as DrawingToolType;
}

/** 原生工具类型反向映射回本应用的工具 id（例如 riskReward → longPosition）。 */
export function toolIdForChartType(type: string): ToolId | null {
  if (type === 'riskReward') return 'longPosition';
  return TOOL_MAP[type] ? (type as ToolId) : null;
}

/**
 * 右侧悬浮快捷画图栏的默认工具（对应 TradingView 收藏栏「星标」）。
 * 用户可自由增删、拖动排序；实际内容存在 localStorage: trade-review-desk:favorite-tools。
 */
export const DEFAULT_FAVORITE_TOOL_IDS: readonly ToolId[] = [
  'trendLine',
  'ray',
  'horizontalLine',
  'parallelChannel',
  'rectangle',
  'fibRetracement',
  'fibExtension',
  'longPosition',
  'shortPosition',
  'text',
  'measure',
  'brush',
];

export const FAVORITES_STORAGE_KEY = 'trade-review-desk:favorite-tools';
export const FAVORITES_BAR_VISIBLE_KEY = 'trade-review-desk:favorites-bar-visible';

/** 快捷键：Alt + 键 -> 工具。 */
export const TOOL_HOTKEYS: Record<string, ToolId> = {
  t: 'trendLine',
  p: 'parallelChannel',
  r: 'rectangle',
  f: 'fibRetracement',
  x: 'text',
  m: 'measure',
  b: 'brush',
  l: 'horizontalLine',
  y: 'ray',
};

/** 工具栏分组定义：用于把常用工具直接摆在左侧。 */
export interface ToolGroup {
  label: string;
  items: readonly ToolMeta[];
}

export const TOOL_GROUPS: readonly ToolGroup[] = [
  { label: '线条', items: LINE_TOOLS.filter((t) => t.id !== 'select') },
  { label: '斐波那契', items: FIB_TOOLS },
  { label: '预测', items: PREDICTION_TOOLS },
  { label: '通道与箱体', items: CHANNEL_TOOLS },
  { label: '标注', items: ANNOTATION_TOOLS },
  { label: '测量与画笔', items: FREEHAND_TOOLS },
];
