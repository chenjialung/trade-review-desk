import './style.css';
import './theme-light.css';
import { ManualFeed, type Chart, type OHLCBar, type TimeFrame, type DrawingToolType, type TradeZone } from '@tradecanvas/chart';
import { ChartWidget, type ChartWidgetOptions, type ToolbarButtonHandle, type WidgetMenuItem, type WidgetLayoutContent } from '@tradecanvas/chart/widget';
import { registerWidgetLocales } from '@tradecanvas/chart/widget/locales';
import {
  APP_STORAGE,
  BINANCE_INSTRUMENTS,
  INSTRUMENTS,
  INSTRUMENT_MAP,
  MT5_INSTRUMENTS,
  TIMEFRAMES,
  TIMEFRAME_MAP,
  canAggregate,
  formatIntervalSeconds,
  isInstrumentId,
  isTimeframeId,
  resolveInstrumentId,
  type InstrumentDef,
  type InstrumentId,
  type TimeframeId,
} from './config';
import { CsvImportError, parseOhlcvCsv, readCsvFile } from './csv';
import { buildDemoDatasets } from './demo';
import { LocalHistoryFeed } from './feed';
import { aggregateBars, mergeBars } from './resample';
import { isMt5Closed } from './mt5-session';
import { US_SESSION_LABEL, filterUsSessionBars } from './us-session';
import {
  ALL_TOOLS,
  DEFAULT_FAVORITE_TOOL_IDS,
  DRAWING_TOOL_IDS,
  FAVORITES_BAR_VISIBLE_KEY,
  FAVORITES_STORAGE_KEY,
  TOOL_GROUPS,
  TOOL_HOTKEYS,
  TOOL_MAP,
  resolveToolType,
  toolIdForChartType,
  type ToolId,
} from './tools';
import { toolbarState } from './drawbar-state';
import { DrawingDefaultsKeeper } from './drawing-defaults';
import { DrawingHistory } from './drawing-history';
import { deleteSelectedDrawings as deleteSelectedDrawingsFromChart, isPlainDeleteKey } from './delete-selected-drawings';
import { applyPureWhiteChartStyle } from './pure-white-chart';
import { registerMonochromeCandleOutline } from './live/monochrome-candle-outline';
import { registerFourBarNumberOverlay } from './live/four-bar-number-indicator';
import { migrateChartRiskRewards, registerRiskRewardRLabels } from './risk-reward-labels';
import { SESSION_INDICATOR_ID, createSessionIndicatorPlugin } from './session-indicator';
import { closeJournal, isJournalOpen, openJournal, quickAddTrade, setTradeJumpHandler } from './journal-ui';
import type { TradeRecordEx } from './journal';
import {
  clearReplaySession,
  clearSavedLayout,
  clearTradeMarks,
  deleteDataset,
  getAllDatasets,
  getDataset,
  loadHiddenSymbols,
  loadReplaySession,
  loadSavedLayout,
  loadTradeMarks,
  mt5ServerOffsetMs,
  putDataset,
  saveHiddenSymbols,
  saveLayout,
  saveReplaySession,
  saveTradeMarks,
  shiftLayoutTimes,
  type StoredDataset,
  type StoredReplaySession,
  type StoredTradeMarks,
} from './store';

registerWidgetLocales();

/* ───────────────────────── 基础状态 ───────────────────────── */

const datasets = new Map<InstrumentId, StoredDataset>();
const feed = new LocalHistoryFeed((symbol) => datasets.get(symbol));

function savedPreferences(): { symbol: InstrumentId; timeframe: TimeframeId } {
  let symbol: InstrumentId = 'XAUUSDT';
  let timeframe: TimeframeId = '15m';
  try {
    const s = localStorage.getItem(APP_STORAGE.activeSymbol);
    if (s && isInstrumentId(s)) symbol = s;
    const t = localStorage.getItem(APP_STORAGE.activeTimeframe);
    if (t && isTimeframeId(t)) timeframe = t;
  } catch { /* ignore */ }
  return { symbol, timeframe };
}

const initialPrefs = savedPreferences();
const SESSION_VISIBLE_KEY = 'trade-review-desk:ui:session-marks';
/** 图表显示类开关（右键菜单）：网格 / 交易记录叠加层 / 十字光标，记住上次选择 */
function readUiFlag(key: string, fallback = true): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : raw !== '0';
  } catch {
    return fallback;
  }
}
function writeUiFlag(key: string, on: boolean): void {
  try { localStorage.setItem(key, on ? '1' : '0'); } catch { /* ignore */ }
}
let gridVisible = readUiFlag(APP_STORAGE.gridVisible);
let tradeMarksVisible = readUiFlag(APP_STORAGE.tradeMarksVisible);
let crosshairVisible = readUiFlag(APP_STORAGE.crosshairVisible);
/** 当前隐藏的品种（顶部不显示标签；数据、画线、回放状态都保留） */
let hiddenSymbols: Set<InstrumentId> = loadHiddenSymbols();
// 早期版本默认把 MT5 黄金/原油藏起来了；升级后恢复显示一次（之后用户仍可手动隐藏）
try {
  const SHOW_MT5_GOLD_OIL_KEY = 'trade-review-desk:ui:show-mt5-gold-oil-v1';
  if (localStorage.getItem(SHOW_MT5_GOLD_OIL_KEY) !== '1') {
    if (hiddenSymbols.has('XAUUSD') || hiddenSymbols.has('WTI')) {
      hiddenSymbols.delete('XAUUSD');
      hiddenSymbols.delete('WTI');
      saveHiddenSymbols(hiddenSymbols);
    }
    localStorage.setItem(SHOW_MT5_GOLD_OIL_KEY, '1');
  }
} catch { /* ignore */ }
let activeSymbol: InstrumentId = initialPrefs.symbol;
let activeTimeframe: TimeframeId = initialPrefs.timeframe;
let emaVisible = true;
/** 各盘时段标记（东京盘 / 伦敦盘 / 美盘）是否显示 */
let sessionVisible = (() => {
  try { return localStorage.getItem(SESSION_VISIBLE_KEY) !== '0'; } catch { return true; }
})();
let magnetEnabled = false;
/** 界面主题：dark 深色（默认）/ light 白色 */
type UiTheme = 'dark' | 'light';
function loadSavedTheme(): UiTheme {
  try {
    return localStorage.getItem(APP_STORAGE.theme) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}
let appTheme: UiTheme = loadSavedTheme();
/** 与实时看盘共用同一个黑白 K 线偏好：在实盘里切换后，历史复盘也保持同一风格。 */
const MONOCHROME_STORAGE_KEY = 'trade-review-desk:live:ui:monochrome-v1';
let monochromeEnabled = readUiFlag(MONOCHROME_STORAGE_KEY, false);
/** 与实时看盘共用同一个「每4根计数」开关。 */
const FOUR_BAR_COUNT_STORAGE_KEY = 'trade-review-desk:live:ui:four-bar-count-v1';
let fourBarCountVisible = readUiFlag(FOUR_BAR_COUNT_STORAGE_KEY, true);
let replayActive = false;
/** 程序内部切换品种 / 周期 / 刷新数据时短暂停掉回放，不算用户点了「退出回放」 */
let replayTransition = false;
let mt5Busy = false;

let activeTool: ToolId = 'select';

let widget: ChartWidget | null = null;
let chart: Chart | null = null;
let drawingDefaults: DrawingDefaultsKeeper | null = null;
/** 画线撤销 / 重做历史：只记画线（新建、拖动、改样式、删除、整批清除），不混入 EMA / 时段标记等指标步骤 */
let drawingHistory: DrawingHistory | null = null;
let widgetReady = false;

const COLLAPSED_GROUPS_KEY = 'trade-review-desk:collapsed-tool-groups';
const DRAWER_COLLAPSED_KEY = 'trade-review-desk:drawbar-collapsed';
/** 由 buildDrawbar 注册的展开分组回调（确保 renderToolButtons 不受模块初始化顺序影响） */
let expandGroupForTool: ((tool: ToolId) => void) | null = null;
/** 右侧悬浮快捷画图栏（用户自定义收藏）的状态 */
let favoriteToolIds: ToolId[] = [...DEFAULT_FAVORITE_TOOL_IDS];
let favoritesBarVisible = true;
let favoritesEditMode = false;
let favoritesBarEl: HTMLElement | null = null;
let favoritesPinned = true;
let favoritesDragId: ToolId | null = null;

/** 防止在恢复布局/切换品种期间触发多余的保存 */
let suppressSave = false;
let saveTimer: number | null = null;

/* ───────────────────────── 交易定位叠加层 ───────────────────────── */

/* ───────────────────────── 回放状态 / 交易标记 ───────────────────────── */

/** 「定位交易」旧版临时叠加线 id（保留清理函数，兼容以前可能残留的布局） */
const overlayDrawingIds = new Set<string>();

function stripOverlayDrawings(layout: unknown): unknown {
  if (overlayDrawingIds.size === 0) return layout;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      const kept = node.filter((item) => {
        if (!item || typeof item !== 'object') return true;
        const obj = item as { id?: unknown; anchors?: unknown };
        return !(typeof obj.id === 'string' && overlayDrawingIds.has(obj.id) && obj.anchors !== undefined);
      });
      return kept.map(walk);
    }
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) out[key] = walk(value);
      return out;
    }
    return node;
  };
  return walk(layout);
}

/**
 * 复盘画布不再使用图表库的「非交易时段压暗」底色。
 * 旧版本把 sessionShadingVisible:true 同时保存在图表设置和每个品种的布局里；
 * 载入/保存时统一剥掉，防止旧存档把它重新打开，留下一条条灰色竖带。
 */
function withoutSessionShading<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => withoutSessionShading(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = key === 'sessionShadingVisible' ? false : withoutSessionShading(item);
    }
    return out as T;
  }
  return value;
}

const REVIEW_CHART_SETTINGS_KEY = 'trade-review-desk:chart-settings';

/** 清掉旧图表全局设置里保存的压暗开关（否则每个品种会继承旧的 true）。 */
function sanitizeReviewChartSettingsStorage(): void {
  try {
    const raw = localStorage.getItem(REVIEW_CHART_SETTINGS_KEY);
    if (!raw) return;
    const cleaned = withoutSessionShading(JSON.parse(raw) as unknown);
    const next = JSON.stringify(cleaned);
    if (next !== raw) localStorage.setItem(REVIEW_CHART_SETTINGS_KEY, next);
  } catch { /* 损坏的旧设置不影响启动 */ }
}

/** 图表就绪/恢复布局后都强制关闭压暗（双保险，避免恢复顺序把灰带带回来）。 */
function disableReviewSessionShading(): void {
  if (!chart) return;
  try { chart.setSessionShadingVisible(false); } catch { /* ignore */ }
}

function clearOverlayDrawings(): void {
  if (!chart || overlayDrawingIds.size === 0) return;
  try { chart.removeDrawings([...overlayDrawingIds]); } catch { /* ignore */ }
  overlayDrawingIds.clear();
}

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** 当前图表回放状态快照（不是回放中返回 null） */
function captureReplaySnapshot(): StoredReplaySession | null {
  if (!chart || !widget || !chart.isReplayActive()) return null;
  const prog = chart.getReplayProgress();
  if (prog.time == null || !Number.isFinite(prog.time)) return null;
  return {
    symbol: activeSymbol,
    timeframe: activeTimeframe,
    time: prog.time,
    until: prog.until ?? prog.time,
    savedAt: Date.now(),
  };
}

/** 把当前回放进度写进 localStorage（按品种各自保存；关掉软件再开也停在同一根 K 线） */
function persistReplaySession(): StoredReplaySession | null {
  // 切周期 / 切品种 / 重载数据期间，库会短暂把旧回放索引映射到新周期的数据上并触发 replayStep；
  // 这时候的进度是过渡态（不是用户真正停的位置），绝不能覆盖切换前已经存好的回放时间点。
  if (replayTransition) return null;
  const snap = captureReplaySnapshot();
  if (snap) saveReplaySession(snap);
  return snap;
}

function findBarIndexAtOrBefore(bars: readonly OHLCBar[], time: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.time <= time) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** 等待图表真正进入回放（widget.replayFrom 少数情况下异步） */
async function waitForReplayActive(timeoutMs = 1500): Promise<boolean> {
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    if (chart?.isReplayActive()) return true;
    await sleep(40);
  }
  return !!chart?.isReplayActive();
}

function clearChartTradeMarks(): void {
  if (!chart) return;
  try { chart.clearSignalMarkers(); } catch { /* ignore */ }
  try { chart.clearTradeZones(); } catch { /* ignore */ }
}

/** 把 localStorage 里保存的该品种交易进出场标记画到图上（回放中会自动随进度揭示） */
function applyStoredTradeMarks(symbol: InstrumentId): void {
  if (!chart) return;
  clearChartTradeMarks();
  // 右键菜单里隐藏了「交易记录」：只清掉图上的箭头和持仓区间，数据仍保留，重新显示时再从存档画回来
  if (!tradeMarksVisible) return;
  const marks = loadTradeMarks(symbol);
  if (!marks) return;
  try {
    if (marks.markers.length > 0) {
      chart.setSignalMarkerStyle({ showLabel: true, showConfidence: false, arrowSize: 26 });
      chart.setSignalMarkers(marks.markers.map((m) => ({ ...m })));
    }
    if (marks.zone) {
      chart.setTradeZoneStyle({ showLabel: true, showPnl: true, fillOpacity: 0.16, borderWidth: 1 });
      chart.addTradeZone({ ...marks.zone });
    }
  } catch (error) {
    console.warn('交易标记绘制失败：', error);
  }
}

function buildTradeMarks(trade: TradeRecordEx, symbol: InstrumentId): StoredTradeMarks {
  const def = INSTRUMENT_MAP[symbol];
  const digits = datasets.get(symbol)?.digits ?? def.digits;
  const fmtPrice = (v: number | null | undefined) => (v == null || !Number.isFinite(v) ? '—' : Number(v).toFixed(digits));
  const isLong = trade.direction !== 'short';
  const direction: 'long' | 'short' = isLong ? 'long' : 'short';
  const sideText = isLong ? '做多' : '做空';
  const sideGlyph = isLong ? '多' : '空';
  const qtyText = trade.quantity != null && Number.isFinite(trade.quantity) ? ` ${trade.quantity} 手` : '';
  const color = isLong ? '#26a69a' : '#ef5350';
  const pnl = trade.pnl != null && Number.isFinite(trade.pnl) ? trade.pnl : null;
  const pnlText = pnl == null ? '' : `（${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}）`;
  const exitColor = pnl == null ? '#8b93a6' : pnl >= 0 ? '#26a69a' : '#ef5350';
  const tradeId = String(trade.id ?? `${trade.entryTime}`).replace(/[^a-zA-Z0-9_-]/g, '') || `${trade.entryTime}`;
  const entry = trade.entryTime;
  const exit = trade.exitTime;
  const entryPrice = trade.entryPrice;
  const exitPrice = trade.exitPrice;

  const markers: StoredTradeMarks['markers'] = [];
  if (entry != null && entryPrice != null) {
    markers.push({
      id: `rd_${tradeId}_entry`,
      time: entry,
      price: entryPrice,
      direction,
      confidence: 1,
      source: '交易日志',
      label: `入场 ${sideText}${qtyText} @ ${fmtPrice(entryPrice)}`,
      color,
      meta: { reviewDeskTrade: tradeId, leg: 'entry' },
    });
  }
  if (exit != null && exitPrice != null) {
    markers.push({
      id: `rd_${tradeId}_exit`,
      time: exit,
      price: exitPrice,
      direction: 'neutral',
      confidence: 1,
      source: '交易日志',
      label: `平仓 @ ${fmtPrice(exitPrice)}${pnlText}`,
      color: exitColor,
      meta: { reviewDeskTrade: tradeId, leg: 'exit' },
    });
  }
  const zone: StoredTradeMarks['zone'] = entry != null && entryPrice != null
    ? {
      id: `rd_${tradeId}_zone`,
      entryTime: entry,
      entryPrice,
      ...(exit != null ? { exitTime: exit } : {}),
      ...(exitPrice != null ? { exitPrice } : {}),
      direction,
      ...(pnl != null ? { pnl } : {}),
      label: `${sideGlyph}${qtyText}`,
      meta: { reviewDeskTrade: tradeId },
    }
    : null;
  return { zone, markers, updatedAt: Date.now() };
}

/**
 * 进入回放并停在指定 K 线（paused）。用 widget.replayFrom 会同时打开底部回放条（播放 / 逐步 / 速度）。
 * 返回是否成功进入。
 */
async function startReplayAtIndex(index: number, play = false): Promise<boolean> {
  if (!chart || !widget || !widgetReady) return false;
  const data = chart.getData();
  if (data.length < 2) return false;
  const idx = Math.max(0, Math.min(Math.floor(index), data.length - 1));
  replayTransition = true;
  try {
    try { widget.replayFrom(idx, play); } catch { /* ignore */ }
    const ok = await waitForReplayActive();
    if (ok) {
      replayActive = true;
      persistReplaySession();
    }
    return ok;
  } finally {
    replayTransition = false;
    updateReplayButton();
    updateHint();
  }
}

/** 程序内部收起当前回放（不清理存档）。回放中 chart.getData() 只返回截断到当前回放位置的 K 线，必须先退出回放才能拿到完整数据。 */
async function stopActiveReplaySilently(): Promise<void> {
  if (!chart || !widget) return;
  const barMounted = !!document.querySelector('.tcw-replay-bar');
  if (!chart.isReplayActive() && !barMounted) return;
  try { chart.replayPause(); } catch { /* ignore */ }
  try {
    if (barMounted) widget.toggleReplay();
    else if (chart.isReplayActive()) chart.replayStop();
  } catch { /* ignore */ }
  const start = performance.now();
  while (performance.now() - start < 1000 && (chart.isReplayActive() || document.querySelector('.tcw-replay-bar'))) {
    await sleep(40);
  }
}

/**
 * 恢复某个品种保存的回放状态（不自动播放，停在保存的那根 K 线）。
 * 没有保存的回放状态时返回 false。
 */
async function restoreReplayForSymbol(symbol: InstrumentId): Promise<boolean> {
  if (!chart || !widget || !widgetReady) return false;
  const saved = loadReplaySession(symbol);
  if (!saved) return false;
  const ds = datasets.get(symbol);
  if (!ds) return false;
  replayTransition = true;
  const prevSuppress = suppressSave;
  suppressSave = true;
  try {
    // 先彻底退出旧的过渡回放，否则 getData() 只有截断数据、回放索引会被夹到最后一根
    await stopActiveReplaySilently();
    // 如果保存时用的是另一个周期，先切回那个周期（能聚合才切）
    if (saved.timeframe !== activeTimeframe && canAggregate(ds.sourceIntervalSec, TIMEFRAME_MAP[saved.timeframe].seconds)) {
      activeTimeframe = saved.timeframe;
      try { localStorage.setItem(APP_STORAGE.activeTimeframe, activeTimeframe); } catch { /* ignore */ }
      renderTimeframes();
      try {
        await widget.setTimeframe(activeTimeframe as TimeFrame);
        await sleep(120);
        await stopActiveReplaySilently();
        ensureEma();
      } catch { /* ignore */ }
    }
    await waitForChartDataReady(symbol, activeTimeframe);
    const data = chart.getData();
    if (data.length < 2) return false;
    let idx = findBarIndexAtOrBefore(data, saved.time);
    if (idx < 0) idx = 0;
    try { widget.replayFrom(idx, false); } catch { return false; }
    const ok = await waitForReplayActive();
    if (!ok) return false;
    const bars = chart.getData();
    const actual = bars[Math.min(idx, bars.length - 1)]!;
    const tfMs = TIMEFRAME_MAP[activeTimeframe].seconds * 1000;
    saveReplaySession({
      symbol,
      timeframe: activeTimeframe,
      time: actual.time,
      until: actual.time + tfMs,
      savedAt: Date.now(),
    });
    replayActive = true;
    return true;
  } finally {
    suppressSave = prevSuppress;
    replayTransition = false;
    updateReplayButton();
    updateHint();
  }
}

/**
 * widget.setTimeframe / setSymbol 的 Promise 会在数据还没灌完时就 resolve（库是分批把聚合后的 K 线塞进图表的），
 * 这时 chart.getData() 只有前几十根，直接按它定位回放会被夹到最后一根（时间点错位）。
 * 这里等到图表里的最后一根 K 线追平数据集的末尾（允许差一个周期），再定位回放。
 */
async function waitForChartDataReady(symbol: InstrumentId, timeframe: TimeframeId, timeoutMs = 6000): Promise<void> {
  const ds = datasets.get(symbol);
  const baseLast = ds?.bars.at(-1)?.time;
  const tfMs = TIMEFRAME_MAP[timeframe].seconds * 1000;
  const start = performance.now();
  while (performance.now() - start < timeoutMs) {
    const data = chart?.getData() ?? [];
    if (data.length >= 2 && (baseLast == null || data[data.length - 1]!.time >= baseLast - tfMs)) return;
    await sleep(50);
  }
}

/**
 * 退出当前品种的回放（专用的「退出回放」按钮 / 日志重新定位时调用）。
 * 退出前先把画线和布局落盘，回放期间画的线、标记不会消失。
 */
async function exitReplayForCurrent(options: { clearSaved?: boolean } = {}): Promise<void> {
  if (!widget || !chart) return;
  persistActiveLayout();
  if (options.clearSaved !== false) clearReplaySession(activeSymbol);
  const barMounted = !!document.querySelector('.tcw-replay-bar');
  if (chart.isReplayActive() || barMounted) {
    replayTransition = true;
    try {
      try { chart.replayPause(); } catch { /* ignore */ }
      if (barMounted) {
        // widget.toggleReplay() 在回放条已挂载时会走 exitReplay()：收起回放条 + chart.replayStop()
        widget.toggleReplay();
      } else {
        chart.replayStop();
      }
    } catch { /* ignore */ } finally {
      replayTransition = false;
    }
  }
  replayActive = false;
  await sleep(80);
  // 退出后再存一次，确保回放期间的所有画线 / 标记都留在布局里
  persistActiveLayout();
  updateReplayButton();
  updateHint();
  updateStatusBar();
}

/** 从日志跳到图表：切到该品种、显示这笔交易的进出场标记；replay=true 时从前 20 根 K 线开始回放 */
async function jumpToTrade(trade: TradeRecordEx, replay: boolean): Promise<void> {
  if (!chart || !widget || !widgetReady) {
    toast('图表还没准备好', 'warn', 2200);
    return;
  }
  const symbol = resolveInstrumentId(trade.symbol);
  if (!symbol) {
    toast(`图表里没有 ${trade.symbol} 这个品种，只能在日志里看`, 'warn', 3400);
    return;
  }
  if (!datasets.has(symbol)) {
    toast(`${INSTRUMENT_MAP[symbol].name} 还没有行情数据，先点「自动更新数据」`, 'warn', 3600);
    return;
  }
  // 如果这个品种被隐藏了，临时取消隐藏，保证顶部能看到当前品种
  if (hiddenSymbols.has(symbol)) {
    setSymbolHidden(symbol, false);
    renderInstrumentTabs();
    toast(`已取消隐藏 ${INSTRUMENT_MAP[symbol].name}（${symbol}），以便显示这笔交易`, 'info', 3200);
  }
  if (symbol !== activeSymbol) await switchSymbol(symbol);
  if (!chart) return;
  // 日志里点「定位 / 回放」= 把这笔交易作为该品种当前的交易标记；先结束该品种原有回放
  await exitReplayForCurrent({ clearSaved: true });

  // 之前若在右键菜单里隐藏了交易记录，点开某笔交易时自动恢复显示，保证能看到箭头和区间
  if (!tradeMarksVisible) {
    tradeMarksVisible = true;
    writeUiFlag(APP_STORAGE.tradeMarksVisible, true);
  }
  const marks = buildTradeMarks(trade, symbol);
  saveTradeMarks(symbol, marks);
  applyStoredTradeMarks(symbol);

  const data = chart.getData();
  const tfMs = TIMEFRAME_MAP[activeTimeframe].seconds * 1000;
  const entry = trade.entryTime;
  const exit = trade.exitTime ?? trade.entryTime;
  const hold = Math.max(exit - entry, tfMs * 6);
  try { chart.goToTime(entry); } catch { /* ignore */ }
  try { chart.setVisibleRange(entry - hold * 1.5, exit + hold * 1.5); } catch { /* ignore */ }

  if (replay) {
    const entryIdx = findBarIndexAtOrBefore(data, entry);
    const startIdx = Math.max(0, (entryIdx < 0 ? 0 : entryIdx) - 20);
    const ok = await startReplayAtIndex(startIdx, false);
    if (ok) {
      toast('已停在入场前 20 根 K 线：点底部回放条的 ▶ 播放 / ⏭ 前进；要结束请点工具栏红色「退出回放」', 'info', 5200);
    } else {
      toast('这笔交易的入场时间不在当前 K 线范围内，无法从这里开始回放', 'warn', 4200);
    }
  } else {
    toast('已定位到这笔交易：图上已标出出入场箭头和持仓区间', 'info', 3600);
  }
}

/* ───────────────────────── DOM 帮助 ───────────────────────── */

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));
}

/** 把 epoch ms 格式化为北京时间（与图表时间轴、日志口径一致）。 */
function formatDate(ms: number, withTime = true): string {
  const d = new Date(ms + 8 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return withTime ? `${date} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : date;
}

function formatNumber(value: number, digits: number): string {
  return value.toFixed(digits);
}

function toast(message: string, kind: 'info' | 'success' | 'warn' | 'error' = 'info', duration = 3200): void {
  const root = $('toast-root');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  root.appendChild(el);
  window.setTimeout(() => {
    el.classList.add('out');
    window.setTimeout(() => el.remove(), 260);
  }, duration);
}

/* ───────────────────────── 顶栏：品种切换 ───────────────────────── */

function visibleInstrumentDefs(): InstrumentDef[] {
  const visible = INSTRUMENTS.filter((def) => !hiddenSymbols.has(def.id));
  return visible.length > 0 ? visible : [...INSTRUMENTS];
}

/** 从一组品种里只取没被隐藏的（全隐藏时退回整组，避免一个都不更新） */
function visibleAmong<T extends { id: InstrumentId }>(defs: readonly T[]): T[] {
  const visible = defs.filter((def) => !hiddenSymbols.has(def.id));
  return visible.length > 0 ? visible : [...defs];
}

function fallbackVisibleSymbol(preferData = true): InstrumentId {
  const visible = visibleInstrumentDefs();
  const preferred: InstrumentId[] = ['XAUUSDT', 'CLUSDT', 'US500', 'EURUSD', 'USDJPY'];
  if (preferData) {
    for (const id of preferred) {
      if (visible.some((def) => def.id === id) && datasets.has(id)) return id;
    }
    const withData = visible.find((def) => datasets.has(def.id));
    if (withData) return withData.id;
  }
  for (const id of preferred) {
    if (visible.some((def) => def.id === id)) return id;
  }
  return visible[0]?.id ?? INSTRUMENTS[0]!.id;
}

function setSymbolHidden(symbol: InstrumentId, hidden: boolean): void {
  if (hidden) hiddenSymbols.add(symbol);
  else hiddenSymbols.delete(symbol);
  saveHiddenSymbols(hiddenSymbols);
}

function updateSymbolsButton(): void {
  const btn = document.getElementById('btn-symbols');
  if (!btn) return;
  const total = INSTRUMENTS.length;
  const hiddenCount = INSTRUMENTS.filter((def) => hiddenSymbols.has(def.id)).length;
  const shown = total - hiddenCount;
  const count = document.getElementById('symbols-count');
  if (count) count.textContent = `${shown}/${total}`;
  btn.classList.toggle('has-hidden', hiddenCount > 0);
  btn.setAttribute('aria-expanded', String(!!document.getElementById('symbols-popover') && !document.getElementById('symbols-popover')!.classList.contains('hidden')));
  btn.title = `当前顶部显示 ${shown} / ${total} 个品种：点这里勾选要显示或隐藏的品种（隐藏不会删数据、画线和回放）`;
}

function renderInstrumentTabs(): void {
  const box = $('instrument-tabs');
  box.innerHTML = '';
  const visibleDefs = visibleInstrumentDefs();
  // 品种多（6 个以上）时用紧凑模式：隐藏代码、缩小间距，配合横向滚动适应以后继续加品种
  box.classList.toggle('dense', visibleDefs.length >= 6);
  for (const def of visibleDefs) {
    const ds = datasets.get(def.id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `inst-btn${def.id === activeSymbol ? ' active' : ''}`;
    btn.dataset.symbol = def.id;
    btn.title = `${def.name}（${def.subtitle}）${ds ? ` · ${ds.bars.length.toLocaleString()} 根 ${formatIntervalSeconds(ds.sourceIntervalSec)} K 线` : ' · 暂无数据'}`;
    const badgeClass = !ds ? 'empty' : ds.isDemo ? 'demo' : '';
    btn.innerHTML = `
      <span class="inst-dot" style="--dot:${def.color}">${def.glyph}</span>
      <span class="inst-label">${def.name}</span>
      <span class="inst-code">${def.id}</span>
      <span class="inst-badge ${badgeClass}" aria-hidden="true"></span>
    `;
    btn.addEventListener('click', () => {
      if (def.id === activeSymbol) return;
      void switchSymbol(def.id);
    });
    box.appendChild(btn);
  }
  // 保证当前选中的标签在可视范围内（以后品种多了可以横向滚动）
  const activeBtn = box.querySelector<HTMLElement>('.inst-btn.active');
  if (activeBtn && box.clientWidth > 0) {
    const left = activeBtn.offsetLeft;
    const right = left + activeBtn.offsetWidth;
    if (left < box.scrollLeft) box.scrollLeft = Math.max(0, left - 4);
    else if (right > box.scrollLeft + box.clientWidth) box.scrollLeft = right - box.clientWidth + 4;
  }
  refreshUpdateButtonLabel();
  updateSymbolsButton();
}

/* ───────────────────────── 品种显示 / 隐藏 弹出面板 ───────────────────────── */

const SYMBOL_EYE_ON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"/><circle cx="12" cy="12" r="2.6"/></svg>';
const SYMBOL_EYE_OFF = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4l16 16"/><path d="M9.9 5.2A9.6 9.6 0 0112 5c6 0 9.5 6 9.5 6a16 16 0 01-3 3.7"/><path d="M6.2 6.8A16.4 16.4 0 002.5 11s3.5 6 9.5 6c1.2 0 2.3-.2 3.3-.6"/><path d="M10.2 10.2a2.6 2.6 0 003.6 3.6"/></svg>';

function renderSymbolsPopover(): void {
  const pop = document.getElementById('symbols-popover');
  if (!pop) return;
  const rows = INSTRUMENTS.map((def) => {
    const hidden = hiddenSymbols.has(def.id);
    const ds = datasets.get(def.id);
    const dataHint = ds ? `${ds.bars.length.toLocaleString()} 根` : '暂无数据';
    const source = def.source === 'binance' ? '币安' : 'MT5';
    return `
      <button type="button" class="sym-row${hidden ? ' is-hidden' : ''}" data-symbol="${def.id}" aria-pressed="${!hidden}" title="${hidden ? `点击显示 ${def.name}（${def.id}）` : `点击隐藏 ${def.name}（${def.id}）`}">
        <span class="sym-eye" aria-hidden="true">${hidden ? SYMBOL_EYE_OFF : SYMBOL_EYE_ON}</span>
        <span class="inst-dot" style="--dot:${def.color}">${def.glyph}</span>
        <span class="sym-main">
          <span class="sym-name">${def.name}</span>
          <span class="sym-code">${def.id}</span>
        </span>
        <span class="sym-meta">
          <span class="sym-source">${source}</span>
          <span class="sym-data">${dataHint}</span>
        </span>
        <span class="sym-state">${hidden ? '已隐藏' : '显示中'}</span>
      </button>`;
  }).join('');
  const hiddenCount = INSTRUMENTS.filter((def) => hiddenSymbols.has(def.id)).length;
  pop.innerHTML = `
    <div class="sym-pop-head">
      <div class="sym-pop-title">顶部显示的品种</div>
    </div>
    <div class="sym-pop-list">${rows}</div>
    <div class="sym-pop-foot">
      <button class="btn btn-mini" type="button" data-sym-action="show-all"${hiddenCount === 0 ? ' disabled' : ''}>全部显示</button>
    </div>`;
}

function positionSymbolsPopover(): void {
  const pop = document.getElementById('symbols-popover');
  const btn = document.getElementById('btn-symbols');
  if (!pop || !btn) return;
  const r = btn.getBoundingClientRect();
  const w = pop.offsetWidth || 332;
  const h = pop.offsetHeight || 360;
  const pad = 8;
  let left = r.left;
  if (left + w > window.innerWidth - pad) left = window.innerWidth - w - pad;
  left = Math.max(pad, left);
  let top = r.bottom + 8;
  if (top + h > window.innerHeight - pad) top = Math.max(pad, window.innerHeight - h - pad);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}

function closeSymbolsPopover(): void {
  const pop = document.getElementById('symbols-popover');
  if (!pop || pop.classList.contains('hidden')) return;
  pop.classList.add('hidden');
  updateSymbolsButton();
}

function openSymbolsPopover(): void {
  const pop = document.getElementById('symbols-popover');
  if (!pop) return;
  renderSymbolsPopover();
  pop.classList.remove('hidden');
  positionSymbolsPopover();
  updateSymbolsButton();
}

function toggleSymbolsPopover(): void {
  const pop = document.getElementById('symbols-popover');
  if (!pop) return;
  if (pop.classList.contains('hidden')) openSymbolsPopover();
  else closeSymbolsPopover();
}

function bindSymbolsPopover(): void {
  const btn = $('btn-symbols');
  const pop = document.createElement('div');
  pop.id = 'symbols-popover';
  pop.className = 'symbols-popover hidden';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', '选择顶部显示的品种');
  document.body.appendChild(pop);

  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleSymbolsPopover();
  });

  pop.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    if (target.closest('[data-sym-action="show-all"]')) {
      if (hiddenSymbols.size === 0) return;
      hiddenSymbols.clear();
      saveHiddenSymbols(hiddenSymbols);
      renderInstrumentTabs();
      renderSymbolsPopover();
      positionSymbolsPopover();
      toast('已显示全部品种', 'info', 1800);
      return;
    }
    const row = target.closest<HTMLButtonElement>('.sym-row');
    if (!row) return;
    const symbol = row.dataset.symbol as InstrumentId;
    if (!isInstrumentId(symbol)) return;
    const def = INSTRUMENT_MAP[symbol];
    const willHide = !hiddenSymbols.has(symbol);
    // 至少保留一个品种在顶部，避免全隐藏后无品种可选
    if (willHide && INSTRUMENTS.every((d) => d.id === symbol || hiddenSymbols.has(d.id))) {
      toast('至少保留一个显示中的品种', 'info', 2200);
      return;
    }
    setSymbolHidden(symbol, willHide);
    const activeHidden = willHide && symbol === activeSymbol;
    const next = activeHidden ? fallbackVisibleSymbol(true) : activeSymbol;
    renderInstrumentTabs();
    if (activeHidden) {
      closeSymbolsPopover();
      if (next !== symbol) void switchSymbol(next);
    } else {
      renderSymbolsPopover();
      positionSymbolsPopover();
    }
    toast(willHide ? `已隐藏 ${def.name}（${symbol}），数据和画线保留` : `已显示 ${def.name}（${symbol}）`, 'info', 1800);
  });

  document.addEventListener('pointerdown', (event) => {
    if (pop.classList.contains('hidden')) return;
    const target = event.target as Element | null;
    if (target && (pop.contains(target) || btn.contains(target))) return;
    closeSymbolsPopover();
  }, true);
  window.addEventListener('resize', closeSymbolsPopover);
  window.addEventListener('blur', closeSymbolsPopover);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeSymbolsPopover();
  });
}

/* ───────────────────────── 周期 ───────────────────────── */

function availableTimeframes(def: InstrumentDef, ds: StoredDataset | undefined): TimeframeId[] {
  const sourceSeconds = ds?.sourceIntervalSec ?? 60;
  const all = TIMEFRAMES.filter((tf) => canAggregate(sourceSeconds, tf.seconds)).map((tf) => tf.id);
  return all.length > 0 ? all : ['1m'];
}

function renderTimeframes(): void {
  const group = $('tf-group');
  const def = INSTRUMENT_MAP[activeSymbol];
  const ds = datasets.get(activeSymbol);
  const available = availableTimeframes(def, ds);
  if (!available.includes(activeTimeframe)) {
    activeTimeframe = available.includes('15m') ? '15m' : available[available.length - 1] ?? '1m';
  }
  group.innerHTML = '';
  for (const tf of TIMEFRAMES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tf-btn${tf.id === activeTimeframe ? ' active' : ''}`;
    btn.dataset.tf = tf.id;
    btn.textContent = tf.label;
    btn.title = `${tf.title}（${tf.id}）`;
    const allowed = available.includes(tf.id);
    btn.disabled = !allowed;
    btn.addEventListener('click', () => {
      void switchTimeframe(tf.id);
    });
    group.appendChild(btn);
  }
}

/* ───────────────────────── 侧栏与状态栏 ───────────────────────── */

function renderToolButtons(): void {
  // 以共享状态为准，确保键盘快捷键与按钮选中状态始终同步 */
  if (toolbarState.activeTool !== activeTool) activeTool = toolbarState.activeTool as ToolId;
  document.querySelectorAll<HTMLButtonElement>('.tool-btn[data-tool]').forEach((btn) => {
    const on = btn.dataset.tool === activeTool;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  // 如果当前工具在某个折叠分组里，展开它并显示当前工具名 */
  const current = document.querySelector<HTMLButtonElement>(`.tool-btn[data-tool="${activeTool}"]`);
  if (current) {
    expandGroupForTool?.(activeTool);
    if (current.getClientRects().length > 0) current.scrollIntoView({ block: 'nearest' });
  }
  const activeName = $('active-tool-name');
  if (activeName) {
    const meta = TOOL_MAP[activeTool];
    activeName.textContent = activeTool === 'select' ? '十字光标' : (meta?.label ?? '');
    activeName.title = meta?.title ?? '';
  }
  markFavoriteChipsActive();
  $('btn-magnet').classList.toggle('active', magnetEnabled);
  $('btn-magnet').setAttribute('aria-pressed', String(magnetEnabled));
}

function updateHint(): void {
  // 图表操作说明已按极简界面要求移除；保留空实现供各状态同步处调用。
}

function updateEmaButton(): void {
  const btn = $('btn-ema');
  btn.classList.toggle('active', emaVisible);
  btn.setAttribute('aria-pressed', String(emaVisible));
}

function updateSessionButton(): void {
  const btn = $('btn-session');
  btn.classList.toggle('active', sessionVisible);
  btn.setAttribute('aria-pressed', String(sessionVisible));
}

function updateThemeButton(): void {
  const btn = document.getElementById('btn-theme');
  if (!btn) return;
  const light = appTheme === 'light';
  btn.classList.toggle('is-light', light);
  const span = btn.querySelector('span');
  if (span) span.textContent = light ? '深色主题' : '白色主题';
  btn.title = light ? '当前是白色主题，点击切回深色主题' : '把界面和图表背景切换成白色主题';
  btn.setAttribute('aria-pressed', String(light));
}

/** 应用主题：页面 CSS 变量 + TradeCanvas 图表 / 控件主题；theme 参数可选是否写入 localStorage */
function applyTheme(theme: UiTheme, persist = true): void {
  appTheme = theme;
  const html = document.documentElement;
  html.setAttribute('data-theme', theme);
  html.style.colorScheme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', theme === 'light' ? '#f5f7fb' : '#171b26');
  if (persist) {
    try { localStorage.setItem(APP_STORAGE.theme, theme); } catch { /* ignore */ }
  }
  if (widget) {
    try { widget.setTheme(theme); } catch { /* ignore */ }
  }
  if (chart) {
    try { chart.setTheme(theme); } catch { /* ignore */ }
    applyReviewChartStyle();
    applyChartDisplayPrefs();
  }
  updateThemeButton();
}

/**
 * 复盘图表的显示风格，与实盘共用同一套规则：
 * 浅色 = 纯白画布；黑白 K 线开启时 = 白底空心阳线 + 实心墨黑阴线（描边由共享插件补齐）。
 */
function applyReviewChartStyle(): void {
  if (!chart) return;
  document.documentElement.classList.toggle('review-mono', monochromeEnabled);
  const white = '#ffffff';
  const ink = '#131722';
  try {
    if (monochromeEnabled) {
      chart.applyOverrides({
        'series.candlestick.upColor': white,
        'series.candlestick.downColor': ink,
        'series.candlestick.wickUpColor': '#000000',
        'series.candlestick.wickDownColor': '#131722',
        'background.color': white,
        'panes.background': white,
        'panes.separatorColor': '#e0e3eb',
        'grid.horizontal.color': '#f0f3fa',
        'grid.vertical.color': '#f0f3fa',
        'crosshair.horizontal.color': '#9598a1',
        'crosshair.vertical.color': '#9598a1',
        'crosshair.labelBackground': '#131722',
        'crosshair.labelTextColor': white,
        'axis.price.lineColor': '#e0e3eb',
        'axis.price.textColor': '#787b86',
        'axis.time.lineColor': '#e0e3eb',
        'axis.time.textColor': '#787b86',
        'legend.textColor': '#131722',
        'legend.labelColor': '#787b86',
        'legend.upColor': '#131722',
        'legend.downColor': '#131722',
        'lastPrice.upColor': '#131722',
        'lastPrice.downColor': '#131722',
        'lastPrice.labelBackground': '#131722',
        'lastPrice.labelTextColor': white,
        'volume.upColor': '#c9cdd6',
        'volume.downColor': '#dfe3eb',
      }, { layer: 'host' });
    } else {
      chart.resetOverrides([
        'background.color', 'panes.background', 'panes.separatorColor',
        'grid.horizontal.color', 'grid.vertical.color',
        'crosshair.horizontal.color', 'crosshair.vertical.color',
        'crosshair.labelBackground', 'crosshair.labelTextColor',
        'axis.price.lineColor', 'axis.price.textColor',
        'axis.time.lineColor', 'axis.time.textColor',
        'legend.textColor', 'legend.labelColor',
        'series.candlestick.upColor', 'series.candlestick.downColor',
        'series.candlestick.wickUpColor', 'series.candlestick.wickDownColor',
        'legend.upColor', 'legend.downColor',
        'lastPrice.upColor', 'lastPrice.downColor',
        'lastPrice.labelBackground', 'lastPrice.labelTextColor',
        'volume.upColor', 'volume.downColor',
      ], { layer: 'host' });
      if (appTheme === 'light') applyPureWhiteChartStyle(chart, true);
    }
    chart.requestRender();
  } catch { /* 只是外观，失败不影响行情与画线 */ }
}

function toggleMonochrome(): void {
  monochromeEnabled = !monochromeEnabled;
  writeUiFlag(MONOCHROME_STORAGE_KEY, monochromeEnabled);
  applyReviewChartStyle();
}

function toggleFourBarCount(): void {
  fourBarCountVisible = !fourBarCountVisible;
  writeUiFlag(FOUR_BAR_COUNT_STORAGE_KEY, fourBarCountVisible);
  try { chart?.requestRender(); } catch { /* ignore */ }
}

function toggleTheme(): void {
  const next: UiTheme = appTheme === 'light' ? 'dark' : 'light';
  applyTheme(next);
  toast(next === 'light' ? '已切换到白色主题' : '已切换到深色主题', 'info', 1800);
}

/* ───────────────────────── 图表显示开关 / 右键菜单 ───────────────────────── */

/** 把记住的显示开关应用到图表（网格、十字光标） */
function applyChartDisplayPrefs(): void {
  if (!chart) return;
  try { chart.setGridVisible(gridVisible); } catch { /* ignore */ }
  try { chart.setCrosshairMode(crosshairVisible ? 'normal' : 'hidden'); } catch { /* ignore */ }
}

function toggleGridVisible(): void {
  gridVisible = !gridVisible;
  writeUiFlag(APP_STORAGE.gridVisible, gridVisible);
  if (chart) {
    try { chart.setGridVisible(gridVisible); } catch { /* ignore */ }
  }
}

function toggleTradeMarksVisible(): void {
  tradeMarksVisible = !tradeMarksVisible;
  writeUiFlag(APP_STORAGE.tradeMarksVisible, tradeMarksVisible);
  applyStoredTradeMarks(activeSymbol);
}

function toggleCrosshairVisible(): void {
  crosshairVisible = !crosshairVisible;
  writeUiFlag(APP_STORAGE.crosshairVisible, crosshairVisible);
  if (chart) {
    try { chart.setCrosshairMode(crosshairVisible ? 'normal' : 'hidden'); } catch { /* ignore */ }
  }
}

interface ChartContextMenuPayloadLite {
  area?: string;
  x?: number;
  y?: number;
}

let chartContextMenuEl: HTMLElement | null = null;
let chartContextMenuNativePoint: { x: number; y: number; at: number } | null = null;

function hideChartContextMenu(): void {
  if (!chartContextMenuEl) return;
  chartContextMenuEl.classList.add('hidden');
}

function renderChartContextMenu(): void {
  const el = chartContextMenuEl;
  if (!el) return;
  const rows: Array<{ action: string; label: string } | 'sep'> = [
    { action: 'toggle-grid', label: gridVisible ? '隐藏网格' : '显示网格' },
    { action: 'toggle-trade-marks', label: tradeMarksVisible ? '隐藏交易记录' : '显示交易记录' },
    { action: 'toggle-session', label: sessionVisible ? '隐藏时段标记' : '显示时段标记' },
    { action: 'toggle-ema', label: emaVisible ? '隐藏 EMA20' : '显示 EMA20' },
    { action: 'toggle-four-bar-count', label: fourBarCountVisible ? '隐藏每4根计数' : '显示每4根计数' },
    { action: 'toggle-crosshair', label: crosshairVisible ? '隐藏十字光标' : '显示十字光标' },
    { action: 'toggle-monochrome', label: monochromeEnabled ? '恢复彩色 K 线' : '切换黑白 K 线' },
    'sep',
    { action: 'scroll-end', label: '回到最新 K 线' },
  ];
  el.innerHTML = '';
  for (const row of rows) {
    if (row === 'sep') {
      const sep = document.createElement('div');
      sep.className = 'ctx-sep';
      el.appendChild(sep);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ctx-item';
    btn.setAttribute('role', 'menuitem');
    btn.dataset.action = row.action;
    btn.textContent = row.label;
    el.appendChild(btn);
  }
}

function installChartContextMenu(): void {
  if (chartContextMenuEl) return;
  const el = document.createElement('div');
  el.id = 'chart-context-menu';
  el.className = 'chart-context-menu hidden';
  el.setAttribute('role', 'menu');
  document.body.appendChild(el);
  chartContextMenuEl = el;

  // 右键原生的鼠标位置（用来把菜单摆在指针旁；比用图表内部坐标换算更稳）
  document.addEventListener('contextmenu', (event) => {
    chartContextMenuNativePoint = { x: event.clientX, y: event.clientY, at: performance.now() };
  }, true);
  document.addEventListener('pointerdown', (event) => {
    const target = event.target as Element | null;
    if (!target?.closest('#chart-context-menu')) hideChartContextMenu();
  }, true);
  window.addEventListener('wheel', hideChartContextMenu, true);
  window.addEventListener('resize', hideChartContextMenu);
  window.addEventListener('blur', hideChartContextMenu);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') hideChartContextMenu();
  });

  el.addEventListener('contextmenu', (event) => event.preventDefault());
  el.addEventListener('click', (event) => {
    const btn = (event.target as Element | null)?.closest<HTMLButtonElement>('.ctx-item');
    if (!btn) return;
    const action = btn.dataset.action ?? '';
    hideChartContextMenu();
    if (action === 'toggle-grid') toggleGridVisible();
    else if (action === 'toggle-trade-marks') toggleTradeMarksVisible();
    else if (action === 'toggle-session') toggleSession();
    else if (action === 'toggle-ema') toggleEma();
    else if (action === 'toggle-four-bar-count') toggleFourBarCount();
    else if (action === 'toggle-crosshair') toggleCrosshairVisible();
    else if (action === 'toggle-monochrome') toggleMonochrome();
    else if (action === 'scroll-end') {
      try { chart?.scrollToEnd(); } catch { /* ignore */ }
    }
  });
}

function showChartContextMenu(payload: ChartContextMenuPayloadLite | undefined): void {
  if (!payload) return;
  installChartContextMenu();
  const el = chartContextMenuEl;
  if (!el) return;

  let cx = Number.NaN;
  let cy = Number.NaN;
  const native = chartContextMenuNativePoint;
  if (native && performance.now() - native.at < 500) {
    cx = native.x;
    cy = native.y;
  } else {
    // 兜底：事件坐标是相对图表画布的像素，加上图表容器在屏幕上的位置
    const host = document.getElementById('chart-host');
    const rect = host?.getBoundingClientRect();
    if (rect && payload.x != null && payload.y != null) {
      cx = rect.left + payload.x;
      cy = rect.top + payload.y;
    }
  }
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) return;

  renderChartContextMenu();
  el.classList.remove('hidden');

  const pad = 8;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  let left = Math.min(cx, window.innerWidth - w - pad);
  left = Math.max(pad, left);
  let top = cy;
  if (top + h > window.innerHeight - pad) top = cy - h;
  top = Math.max(pad, Math.min(top, window.innerHeight - h - pad));
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

function updateReplayButton(): void {
  const inReplay = !!chart?.isReplayActive();
  if (inReplay) replayActive = true;
  else if (!document.querySelector('.tcw-replay-bar')) replayActive = false;
  const btn = $<HTMLButtonElement>('btn-replay');
  const exitBtn = document.getElementById('btn-exit-replay');
  const barOpen = !!document.querySelector('.tcw-replay-bar');
  const showExit = replayActive || barOpen;
  btn.setAttribute('aria-pressed', String(replayActive));
  btn.disabled = replayActive;
  const span = btn.querySelector('span');
  if (span) span.textContent = replayActive ? '回放中' : '复盘回放';
  btn.title = replayActive
    ? '当前品种正在回放中；要结束请点右边红色「退出回放」'
    : 'K 线回放：在图表上点一根 K 线作为起点，隐藏后面的行情逐根复盘';
  if (exitBtn) {
    exitBtn.classList.toggle('hidden', !showExit);
    exitBtn.setAttribute('aria-hidden', String(!showExit));
  }
}

/** 回放条处于“点击一根 K 线开始回放”的选点状态时，避免点到已有画线被当成选中/拖动，而是让点击落到 K 线上 */
function replayIsPicking(): boolean {
  const bar = document.querySelector<HTMLElement>('.tcw-replay-bar');
  return !!bar && bar.getAttribute('data-mode') === 'select';
}

function setExistingDrawingsLocked(locked: boolean): void {
  if (!chart) return;
  try {
    const ids = chart.getDrawings().map((d) => d.id);
    if (ids.length === 0) return;
    if (locked) chart.setDrawingsLocked(ids, true);
    else chart.unlockAllDrawings();
  } catch { /* ignore */ }
}

function syncReplayPicking(): void {
  if (!chart) return;
  // 只有在图表尚未进入回放（还在选起点）时才锁住画线；真正回放开始后允许继续画新的线 */
  const active = chart.isReplayActive();
  const picking = !active && replayIsPicking();
  setExistingDrawingsLocked(picking);
  updateReplayButton();
}

let replayPickingObserver: MutationObserver | null = null;
let replayPickingPoll: number | null = null;

function startReplayPickingWatch(): void {
  if (replayPickingObserver) return;
  const root = document.querySelector('.tcw-root');
  if (!root) return;
  replayPickingObserver = new MutationObserver(() => {
    syncReplayPicking();
  });
  replayPickingObserver.observe(root, { subtree: true, attributes: true, attributeFilter: ['data-mode', 'class'], childList: true });
  // 兜底轮询（极少数情况下属性变化在观察器之外）
  replayPickingPoll = window.setInterval(() => syncReplayPicking(), 400);
}

function stopReplayPickingWatch(): void {
  if (replayPickingObserver) {
    replayPickingObserver.disconnect();
    replayPickingObserver = null;
  }
  if (replayPickingPoll != null) {
    window.clearInterval(replayPickingPoll);
    replayPickingPoll = null;
  }
  setExistingDrawingsLocked(false);
}

/** 图表左上角极简图例（与实盘同款）：只显示品种名和最近 24 小时涨跌幅，不铺开 OHLCV 长说明。 */
function updateReviewMiniLegend(): void {
  const symEl = document.getElementById('chart-mini-sym');
  const chgEl = document.getElementById('chart-mini-chg');
  const def = INSTRUMENT_MAP[activeSymbol];
  if (symEl) symEl.textContent = def.name;
  if (!chgEl) return;
  const show = (text: string, cls: 'up' | 'down' | 'flat'): void => {
    chgEl.textContent = text;
    chgEl.className = cls;
  };
  const raw = datasets.get(activeSymbol)?.bars;
  if (!raw || raw.length < 2) {
    show('—', 'flat');
    return;
  }
  const last = raw[raw.length - 1]!;
  const cutoff = last.time - 86_400_000;
  // 取 24 小时前或之前最近的一根作为基准；不足 24 小时的新品种用最早一根。
  let ref = raw[0]!;
  let lo = 0;
  let hi = raw.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const bar = raw[mid]!;
    if (bar.time <= cutoff) { ref = bar; lo = mid + 1; }
    else { hi = mid - 1; }
  }
  if (!Number.isFinite(ref.close) || ref.close === 0 || !Number.isFinite(last.close)) {
    show('—', 'flat');
    return;
  }
  const pct = ((last.close - ref.close) / ref.close) * 100;
  if (!Number.isFinite(pct)) { show('—', 'flat'); return; }
  show(`${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`, pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat');
}

function updateStatusBar(): void {
  const info = $('status-info');
  if (!widgetReady || !chart) {
    info.innerHTML = '';
    return;
  }
  updateReviewMiniLegend();
  const ds = datasets.get(activeSymbol);
  const def = INSTRUMENT_MAP[activeSymbol];
  if (!ds) {
    info.innerHTML = '';
    return;
  }
  const tf = TIMEFRAME_MAP[activeTimeframe];
  const bars = feed.getAggregated(activeSymbol, activeTimeframe);
  const first = bars[0]?.time ?? ds.bars[0]!.time;
  const last = bars[bars.length - 1]?.time ?? ds.bars[ds.bars.length - 1]!.time;
  const sourceBadge = ds.isDemo
    ? '<span class="pill pill-demo">演示数据（模拟）</span>'
    : ds.fileName === 'MT5 自动更新' || ds.fileName.startsWith('MT5')
      ? `<span class="pill pill-live">MT5 · ${esc(ds.brokerSymbol ?? def.id)}</span>`
      : ds.fileName.startsWith('币安')
        ? `<span class="pill pill-live">币安 · ${esc(ds.brokerSymbol ?? def.id)} · ${formatIntervalSeconds(ds.sourceIntervalSec)}</span>`
        : `<span class="pill">CSV · ${esc(ds.fileName)}</span>`;
  const drawCount = chart ? chart.getDrawings().length : 0;
  info.innerHTML = `
    ${sourceBadge}
    <span class="pill">源周期 <b>${formatIntervalSeconds(ds.sourceIntervalSec)}</b></span>
    <span class="pill"><b>${bars.length.toLocaleString()}</b> 根 ${tf.label}</span>
    <span class="pill">${formatDate(first)} → ${formatDate(last)}</span>
    <span class="pill">画线 <b>${drawCount}</b></span>
  `;
}

/* ───────────────────────── 图表初始化 ───────────────────────── */

/** 在内置工具栏里挂一个「记一笔交易」按钮：取当前图表最新可见价格预填交易表单 */
function installQuickJournalButton(w: ChartWidget): void {
  const handle = w.addToolbarButton({
    id: 'journal-quick',
    label: '记一笔交易（用当前图表价格预填）',
    text: '＋ 记一笔',
    side: 'left',
    onClick: () => {
      let price: number | null = null;
      try {
        const bars = chart?.getData() ?? [];
        const last = bars[bars.length - 1];
        if (last && Number.isFinite(last.close)) price = last.close;
        const ds = datasets.get(activeSymbol);
        if (!price && ds) price = ds.bars[ds.bars.length - 1]?.close ?? null;
      } catch { /* ignore */ }
      quickAddTrade(activeSymbol, price, TIMEFRAME_MAP[activeTimeframe].title);
    },
  });
  // 给按钮加一点样式类，方便和 host 样式对齐
  if (handle?.element) handle.element.classList.add('tcw-journal-quick');
}

function defaultToolbarItems(): WidgetMenuItem[] {
  return [];
}

function createWidget(): void {
  // 先清掉旧版全局设置里保存的「非交易时段压暗」开关，再创建图表，避免启动瞬间闪出灰带。
  sanitizeReviewChartSettingsStorage();
  const host = $('chart-host');
  const options: ChartWidgetOptions = {
    symbol: activeSymbol,
    timeframe: activeTimeframe as TimeFrame,
    locale: 'zh',
    theme: appTheme,
    feed,
    historyLimit: 50000,
    symbols: INSTRUMENTS.map((item) => item.id),
    timeframes: TIMEFRAMES.map((item) => item.id) as TimeFrame[],
    customTimeframes: false,
    chartTypes: ['candlestick'],
    persistSettings: { key: 'trade-review-desk:chart-settings' },
    features: {
      sidebar: false,
      statusBar: false,
      alerts: false,
      objectTree: false,
      symbolInfo: false,
      settings: false,
      indicatorSettings: false,
      drawingSettings: true,
      dataWindow: false,
      commandPalette: false,
      hotkeySheet: false,
      goToDate: false,
      screenshot: false,
      copyImage: false,
      shareView: false,
      autoFib: false,
      themeToggle: false,
      fullscreen: false,
      accountPanel: false,
      orderTicket: false,
      tradeButtons: false,
      bracketOrders: false,
      depthLadder: false,
      tape: false,
      layouts: false,
      indicatorTemplates: false,
      compare: false,
      indicatorLegend: true,
      'indicatorLegend.values': true,
      'indicatorLegend.visibility': false,
      'indicatorLegend.settings': false,
      'indicatorLegend.remove': false,
      'indicatorLegend.more': false,
      'indicatorLegend.alert': false,
      navigation: false,
      'navigation.zoom': false,
      'navigation.scroll': false,
      'navigation.reset': false,
      intervalTyping: false,
      symbolTyping: false,
      dragDropImport: false,
      favoritesBar: false,
      marks: false,
      hotkeys: true,
      // 关闭 TradeCanvas 自带的 Alt+T/H/J/V 工具快捷键（它默认会拦截 Alt+T 触发内置工具），由本应用统一处理
      'hotkeys.tools': false,
      'hotkeys.resetView': true,
      'hotkeys.save': false,
      'hotkeys.commandPalette': false,
      'hotkeys.symbolSearch': false,
      'hotkeys.goToDate': false,
      'hotkeys.help': false,
      'hotkeys.invertScale': false,
      // K 线空白处右键改用应用自己的菜单（见 installChartContextMenu），关掉库自带的右键菜单避免重叠
      'menu.chart': false,
      'menu.chart.order': false,
      'menu.chart.orderTicket': false,
      'menu.chart.alert': false,
      'menu.chart.exportData': false,
      'menu.chart.goToDate': false,
      'menu.chart.paneScale': false,
      'menu.drawing.alert': false,
      'menu.drawing.order': false,
      'menu.drawing.group': false,
      'menu.drawing.lock': false,
      replay: true,
      'toolbar.replay': false,
    },
    chartOptions: {
      // 图表时间轴统一按北京时间显示（数据本身存的是真 UTC；日志也是按北京时间展示）
      timeZone: 'Asia/Shanghai',
      numberLocale: 'en-US',
      features: {
        drawings: true,
        drawingTools: DRAWING_TOOL_IDS,
        drawingMagnet: true,
        drawingUndoRedo: true,
        trading: false,
        indicators: true,
        indicatorIds: ['ema', SESSION_INDICATOR_ID],
        panning: true,
        zooming: true,
        crosshair: true,
        crosshairTooltip: 'hold',
        keyboard: true,
        priceAxis: true,
        timeAxis: true,
        grid: true,
        // 与实盘一致的极简图例：关闭库自带的 OHLCV 长图例，由左上角「品种名 + 涨跌幅」覆盖层代替。
        legend: false,
        indicatorValueLabels: true,
        priceAxisAddButton: false,
      },
    },
    chartMenuItems: () => defaultToolbarItems(),
    onReady: (readyChart: Chart, readyWidget: ChartWidget) => {
      chart = readyChart;
      widget = readyWidget;
      widgetReady = true;
      installQuickJournalButton(readyWidget);
      bindChartEvents(readyChart);
      void afterReady();
    },
  };

  widget = new ChartWidget(host, options);
}

async function afterReady(): Promise<void> {
  if (!chart || !widget) return;
  try { widget.setTheme(appTheme); } catch { /* ignore */ }
  chart.setTheme(appTheme);
  // 与实盘同步的共享覆盖层：每 4 根计数、黑白空心蜡烛描边。
  try {
    registerFourBarNumberOverlay(
      chart,
      () => activeTimeframe,
      () => fourBarCountVisible,
      () => activeSymbol.endsWith('USDT') ? 'continuous' : 'session',
    );
  } catch { /* ignore */ }
  try { registerMonochromeCandleOutline(chart, () => monochromeEnabled); } catch { /* ignore */ }
  applyReviewChartStyle();
  chart.setDrawingTool(null);
  applyChartDisplayPrefs();
  // 复盘画布保持纯白：关闭图表库的非交易时段压暗底色（灰条），时段只由「时段」指标的边界线/开盘点标注。
  disableReviewSessionShading();
  // 各盘时段标记（自定义指标，画在价格区，不进画线、不进布局）
  try { chart.registerIndicator(createSessionIndicatorPlugin()); } catch { /* ignore */ }
  // 多/空仓位：需要界面时只保留紧凑的 R:R 标签（由覆盖层插件绘制，原生长文字默认关闭）
  registerRiskRewardRLabels(chart);
  // 仅注册这三种画线工具的默认样式 */
  try {
    chart.setDrawingToolDefaults('trendLine', {});
    chart.setDrawingToolDefaults('parallelChannel', {});
    chart.setDrawingToolDefaults('rectangle', {});
  } catch { /* ignore */ }
  // 多头/空头仓位：默认盈损比 2，只保留 R:R 小标签（完整原生标签默认关闭）
  try {
    chart.setDrawingToolDefaults('riskReward', { rewardRatio: 2, showLabels: false });
  } catch { /* ignore */ }
  // 画线工具默认模板：记住上一次修改后的样式/选项，之后新画同类工具直接沿用（复盘台与实时看盘共用）
  try {
    drawingDefaults?.dispose();
    drawingDefaults = new DrawingDefaultsKeeper(chart);
  } catch { /* ignore */ }

  // 恢复当前品种布局（画线、指标、周期）
  suppressSave = true;
  try {
    await restoreOrInitLayout(activeSymbol);
    try { chart.setTimeZone('Asia/Shanghai'); } catch { /* ignore */ }
    applyStoredTradeMarks(activeSymbol);
    // 上次关软件时这个品种还在回放：恢复回放条并停在原来那根 K 线（不自动播放）
    await restoreReplayForSymbol(activeSymbol);
  } finally {
    suppressSave = false;
  }
  // 画线撤销/重做历史：以恢复后的画线为起点（只记录画线本身，不含 EMA / 时段标记等指标步骤）
  try {
    drawingHistory?.dispose();
    drawingHistory = new DrawingHistory(chart, {
      shouldRecord: () => !suppressSave,
      onRestore: () => {
        persistActiveLayout();
        updateStatusBar();
        updateHint();
      },
    });
  } catch { /* ignore */ }
  refreshEmptyState();
  updateStatusBar();
  updateReplayButton();
  updateHint();
  renderInstrumentTabs();
  renderTimeframes();
}

function bindChartEvents(c: Chart): void {
  const scheduleSave = () => {
    if (suppressSave) return;
    if (saveTimer != null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      if (!widget) return;
      // 回放期间也照常保存：回放里画的线、写的标记在退出回放 / 切品种后都要保留
      try {
        saveLayout(activeSymbol, withoutSessionShading(stripOverlayDrawings(widget.captureLayout())));
      } catch { /* ignore */ }
      updateStatusBar();
    }, 450);
  };

  c.on('drawingCreate', (event) => {
    // 画笔 / 高亮笔（TradeCanvas 的 freehand 工具）：库里的 screenBox 用 WeakMap 按 anchors 数组缓存了
    // 创建初期的外接框，之后自由手不断往同一个数组里追加点也不会刷新缓存，导致画完后只有起笔那几像素
    // 能点中、其余部分选不中。这里在画完时把 anchors 换成一个新数组（内容不变），让缓存重新按完整
    // 点集计算一次，鼠标选择就恢复正常。
    try {
      const payload = ((event as unknown as { payload?: { id?: string; type?: string; drawn?: boolean } }).payload ?? {});
      if (payload.id && (payload.type === 'brush' || payload.type === 'highlighter')) {
        const created = c.getDrawings().find((d) => d.id === payload.id);
        if (created) {
          c.amendNewDrawing(payload.id, { anchors: created.anchors.map((a) => ({ ...a })) });
        }
      }
    } catch { /* ignore */ }
    scheduleSave();
    updateStatusBar();
    // 新画的仓位图如果用了默认的空头方向，自动纠正成当前选中工具（多 / 空）的语义 */
    if (activeTool === 'longPosition' || activeTool === 'shortPosition') {
      correctNewPositionDirection(activeTool === 'longPosition' ? 'long' : 'short');
    }
  });
  c.on('drawingUpdate', () => scheduleSave());
  c.on('drawingRemove', () => {
    scheduleSave();
    updateStatusBar();
  });
  c.on('drawingSelect', () => scheduleSave());
  c.on('indicatorAdd', () => scheduleSave());
  c.on('indicatorRemove', () => scheduleSave());
  c.on('indicatorChange', () => scheduleSave());
  c.on('stateChange', () => scheduleSave());

  c.on('drawingToolChange', (event) => {
    const payload = ((event as unknown as { payload?: { tool?: DrawingToolType | null } }).payload ?? {}) as { tool?: DrawingToolType | null };
    const rawType = payload.tool ?? null;
    if (rawType) {
      // 原生 riskReward 可能来自我们自己的多 / 空仓位：保持当前选择的「多 / 空」语义，不要被原生类型覆盖 */
      const mapped = toolIdForChartType(rawType);
      const keepAlias = rawType === 'riskReward' && (activeTool === 'longPosition' || activeTool === 'shortPosition');
      if (!keepAlias && mapped && TOOL_MAP[mapped]) {
        activeTool = mapped;
        toolbarState.activeTool = mapped;
      }
    } else {
      // 画完或取消后回到选择模式
      activeTool = 'select';
      toolbarState.activeTool = 'select';
    }
    renderToolButtons();
    updateHint();
  });

  c.on('replayState', (event) => {
    const payload = ((event as unknown as { payload?: { state?: string } }).payload ?? {}) as { state?: string };
    const wasActive = replayActive;
    replayActive = (payload.state ?? 'stopped') !== 'stopped';
    if (replayActive) {
      // 回放期间切回选择模式，避免误画在回放截面上
      exitDrawingTool();
      stopReplayPickingWatch();
      // 真正进入回放后解锁画线，允许继续在回放截面上画新线
      setExistingDrawingsLocked(false);
      persistReplaySession();
    } else {
      // 可能是退出回放，也可能只是回放条关闭；按当前 DOM 状态同步
      const bar = document.querySelector<HTMLElement>('.tcw-replay-bar');
      const stillOpen = !!bar && bar.getAttribute('data-mode') !== null;
      if (!stillOpen) stopReplayPickingWatch();
      else syncReplayPicking();
      // 不是程序内部切换（切周期/切品种/刷新数据）导致的停止 = 用户自己退出了回放
      if (!replayTransition && wasActive) {
        clearReplaySession(activeSymbol);
        persistActiveLayout();
      }
    }
    updateReplayButton();
    updateHint();
    updateStatusBar();
  });
  c.on('replayComplete', () => {
    toast('回放已到最后一根 K 线', 'info', 2000);
  });
  c.on('replayStep', () => {
    replayActive = true;
    persistReplaySession();
    updateReplayButton();
    updateStatusBar();
  });

  // K 线空白处右键（库只在没点中画线时触发）：弹出应用自己的显示开关菜单
  c.on('chartContextMenu', (event) => {
    const wrapped = event as unknown as { payload?: ChartContextMenuPayloadLite };
    const payload = (wrapped && wrapped.payload ? wrapped.payload : event) as unknown as ChartContextMenuPayloadLite;
    showChartContextMenu(payload);
  });
}

/* ───────────────────────── 布局恢复与切换 ───────────────────────── */

function layoutMatchesSymbol(raw: unknown, symbol: InstrumentId): raw is WidgetLayoutContent {
  return typeof raw === 'object' && raw !== null &&
    (raw as WidgetLayoutContent).symbol === symbol &&
    typeof (raw as WidgetLayoutContent).timeframe === 'string' &&
    isTimeframeId((raw as WidgetLayoutContent).timeframe);
}

function ensureEma(): void {
  if (!chart) return;
  const active = chart.getActiveIndicators();
  const hasEma = active.some((ind) => ind.id === 'ema');
  if (!hasEma) {
    try {
      chart.addIndicator('ema', { period: 20 });
    } catch { /* ignore */ }
  }
  // 保证只有 EMA + 时段标记
  for (const ind of chart.getActiveIndicators()) {
    if (ind.id !== 'ema' && ind.id !== SESSION_INDICATOR_ID) chart.removeIndicator(ind.instanceId);
  }
  try {
    chart.setIndicatorVisible('tc_ema_1', emaVisible);
  } catch { /* ignore */ }

  // 时段标记：按开关保证有且只有一个实例
  let session = chart.getActiveIndicators().find((ind) => ind.id === SESSION_INDICATOR_ID);
  if (!session) {
    try {
      chart.addIndicator(SESSION_INDICATOR_ID as never);
    } catch { /* ignore */ }
    session = chart.getActiveIndicators().find((ind) => ind.id === SESSION_INDICATOR_ID);
  }
  if (session) {
    try { chart.setIndicatorVisible(session.instanceId, sessionVisible); } catch { /* ignore */ }
  }
}

/** 显示 / 隐藏各盘时段标记 */
function toggleSession(): void {
  sessionVisible = !sessionVisible;
  try { localStorage.setItem(SESSION_VISIBLE_KEY, sessionVisible ? '1' : '0'); } catch { /* ignore */ }
  updateSessionButton();
  if (!chart) return;
  ensureEma();
  persistActiveLayout();
}

async function restoreOrInitLayout(symbol: InstrumentId): Promise<void> {
  if (!chart || !widget) return;
  const ds = datasets.get(symbol);
  const rawSaved = loadSavedLayout(symbol);
  // 旧存档的 settings 里带着 sessionShadingVisible:true；恢复前先清掉，否则 restoreLayout 会把灰带重新打开。
  const saved = rawSaved == null ? null : withoutSessionShading(rawSaved);
  if (ds && layoutMatchesSymbol(saved, symbol)) {
    const savedTf = saved.timeframe;
    if (isTimeframeId(savedTf) && canAggregate(ds.sourceIntervalSec, TIMEFRAME_MAP[savedTf].seconds)) {
      activeTimeframe = savedTf;
    } else {
      activeTimeframe = availableTimeframes(INSTRUMENT_MAP[symbol], ds).includes('15m')
        ? '15m'
        : availableTimeframes(INSTRUMENT_MAP[symbol], ds)[0]!;
    }
    try {
      await widget.restoreLayout(saved);
      // 旧存档已按关闭压暗还原；再锁一次，确保任何恢复分支后画布都是纯白。
      disableReviewSessionShading();
      if (rawSaved !== saved) saveLayout(symbol, saved);
      // restoreLayout 可能带来原指标，确保只有 EMA20
      const ema = chart.getActiveIndicators().find((ind) => ind.id === 'ema');
      if (ema) {
        try { chart.updateIndicator(ema.instanceId, { period: 20, source: 'close' }); } catch { /* ignore */ }
        try { chart.setIndicatorVisible(ema.instanceId, emaVisible); } catch { /* ignore */ }
      }
      ensureEma();
      try { chart.setTimeZone('Asia/Shanghai'); } catch { /* ignore */ }
      applyChartDisplayPrefs();
      // 旧存档里的仓位默认带着长文字：首次加载迁移成只保留 R:R，并立刻写回布局
      if (migrateChartRiskRewards(chart, `review:${symbol}`)) persistActiveLayout();
      return;
    } catch {
      // 布局损坏或数据不匹配：退回默认 */
    }
  }

  // 无保存布局：按默认周期重新加载该品种数据 */
  const tfList = availableTimeframes(INSTRUMENT_MAP[symbol], ds);
  if (!tfList.includes(activeTimeframe)) {
    activeTimeframe = tfList.includes('15m') ? '15m' : tfList[0]!;
  }
  try {
    await widget.setSymbol(symbol);
    await widget.setTimeframe(activeTimeframe as TimeFrame);
  } catch { /* ignore */ }
  await new Promise((r) => window.setTimeout(r, 80));
  if (chart) {
    try { chart.clearDrawings(); } catch { /* ignore */ }
    ensureEma();
    try { chart.setTimeZone('Asia/Shanghai'); } catch { /* ignore */ }
    applyChartDisplayPrefs();
    try { chart.scrollToEnd(); } catch { /* ignore */ }
    migrateChartRiskRewards(chart, `review:${symbol}`);
  }
  disableReviewSessionShading();
}

function persistActiveLayout(): void {
  if (!widget || !widgetReady) return;
  // 回放期间同样保存（captureLayout 只存画线、指标、周期、布局，不存回放进度；回放进度另有存档）
  try {
    saveLayout(activeSymbol, withoutSessionShading(stripOverlayDrawings(widget.captureLayout())));
  } catch { /* ignore */ }
}

async function switchSymbol(next: InstrumentId): Promise<void> {
  if (!widget || !chart || !widgetReady) return;
  if (next === activeSymbol) return;

  // 1) 把当前品种的回放进度单独存档（不删！切回来还停在这一根 K 线）
  if (chart.isReplayActive()) persistReplaySession();
  // 2) 保存画线 / 布局（允许在回放中保存）
  persistActiveLayout();
  // 3) 收起当前品种的回放条并停止回放；程序内部切换，不清理它的回放存档
  replayTransition = true;
  try {
    const barMounted = !!document.querySelector('.tcw-replay-bar');
    try { chart.replayPause(); } catch { /* ignore */ }
    if (barMounted) widget.toggleReplay();
    else if (chart.isReplayActive()) chart.replayStop();
  } catch { /* ignore */ } finally {
    replayTransition = false;
  }
  replayActive = false;
  updateReplayButton();
  clearOverlayDrawings();
  exitDrawingTool();

  suppressSave = true;
  const loading = showLoading(`正在切换到 ${INSTRUMENT_MAP[next].name}…`);
  try {
    activeSymbol = next;
    try { localStorage.setItem(APP_STORAGE.activeSymbol, next); } catch { /* ignore */ }
    renderInstrumentTabs();
    renderTimeframes();
    updateStatusBar();
    await restoreOrInitLayout(next);
    applyStoredTradeMarks(next);
    // 该品种之前没点「退出回放」的话，切回来继续停在原来的 K 线
    await restoreReplayForSymbol(next);
    try { localStorage.setItem(APP_STORAGE.activeTimeframe, activeTimeframe); } catch { /* ignore */ }
  } catch (error) {
    toast(`切换品种失败：${error instanceof Error ? error.message : String(error)}`, 'error');
  } finally {
    loading.remove();
    suppressSave = false;
    refreshEmptyState();
    renderInstrumentTabs();
    renderTimeframes();
    updateStatusBar();
    updateReplayButton();
    updateHint();
    // 切换品种后旧图的历史不再适用，以新品种当前画线为起点
    drawingHistory?.reset();
  }
}

async function switchTimeframe(next: TimeframeId): Promise<void> {
  if (!widget || !chart || !widgetReady) return;
  if (next === activeTimeframe) return;
  const ds = datasets.get(activeSymbol);
  if (!canAggregate(ds?.sourceIntervalSec ?? 60, TIMEFRAME_MAP[next].seconds)) return;

  // 记录回放进度：切周期不退出回放，而是切完后在同一个时间点继续回放
  const replaySnap = captureReplaySnapshot();
  persistActiveLayout();
  if (replaySnap) {
    saveReplaySession({ ...replaySnap, timeframe: next, savedAt: Date.now() });
  }
  exitDrawingTool();
  clearOverlayDrawings();

  activeTimeframe = next;
  try { localStorage.setItem(APP_STORAGE.activeTimeframe, next); } catch { /* ignore */ }
  renderTimeframes();
  suppressSave = true;
  // setTimeframe 会让库自动结束回放；这里用 transition 标记，避免被当成用户点了「退出回放」
  replayTransition = true;
  const loading = showLoading(`正在切换到 ${TIMEFRAME_MAP[next].label}…`);
  try {
    try { chart.replayPause(); } catch { /* ignore */ }
    await widget.setTimeframe(next as TimeFrame);
    await new Promise((r) => window.setTimeout(r, 120));
    if (chart) {
      ensureEma();
      if (replaySnap) {
        const ok = await restoreReplayForSymbol(activeSymbol);
        if (!ok) {
          clearReplaySession(activeSymbol);
          toast('这个周期下没有对应的 K 线，回放已结束', 'warn', 3000);
          try { chart.scrollToEnd(); } catch { /* ignore */ }
        }
      } else {
        try { chart.scrollToEnd(); } catch { /* ignore */ }
      }
    }
  } catch (error) {
    toast(`切换周期失败：${error instanceof Error ? error.message : String(error)}`, 'error');
  } finally {
    replayTransition = false;
    loading.remove();
    suppressSave = false;
    updateStatusBar();
    updateReplayButton();
    updateHint();
    drawingHistory?.reset();
  }
}

/* ───────────────────────── 画线工具栏 ───────────────────────── */

function exitDrawingTool(): void {
  if (chart) {
    try { chart.setDrawingTool(null); } catch { /* ignore */ }
  }
  positionLabelClear();
  activeTool = 'select';
  toolbarState.activeTool = 'select';
  renderToolButtons();
  updateHint();
}

/* ───────────────────────── 多头 / 空头仓位（原生 riskReward 的别名封装） ───────────────────────── */

/** 为某个仓位方向临时设定默认止损方向：多头需要 入场 > 止损，空头需要 入场 < 止损 */
function applyPositionDirection(kind: 'long' | 'short'): void {
  if (!chart) return;
  try {
    // 借原生 riskReward 的 rewardRatio 默认值把「自动止盈距离」保持 1:2；
    // 真正的方向由用户第一下（入场）到第二下（止损）的上下关系决定；这里只确保初始参考线放在正确一侧。
    chart.setDrawingToolDefaults('riskReward', { rewardRatio: 2, showLabels: false });
  } catch { /* ignore */ }
  void kind;
}

/** 画完后把新画的那张仓位图定名（多头仓位 / 空头仓位），并把默认方向纠正为当前工具语义 */
function correctNewPositionDirection(kind: 'long' | 'short'): void {
  if (!chart) return;
  const drawings = chart.getDrawings();
  const latest = drawings[drawings.length - 1];
  if (!latest || latest.type !== 'riskReward') return;
  const [entry, second] = latest.anchors;
  if (!entry || !second) return;
  const isLongByPrice = second.price < entry.price;
  const wantLong = kind === 'long';
  let targetId = latest.id;
  try {
    if (isLongByPrice !== wantLong) {
      // 用户把止损点在了反方向：按当前工具语义翻转第二个锚点价格（多头把止损放到入场下方，空头放到上方）
      const dist = Math.max(Math.abs(entry.price - second.price), Math.abs(entry.price) * 0.001);
      const flippedStop = wantLong ? entry.price - dist : entry.price + dist;
      chart.updateDrawing(latest.id, {
        anchors: [{ ...entry }, { ...second, price: flippedStop }],
        name: wantLong ? '多头仓位' : '空头仓位',
      });
    } else {
      chart.updateDrawing(latest.id, { name: wantLong ? '多头仓位' : '空头仓位' });
    }
  } catch { /* ignore */ }
  positionLabelSet(wantLong ? '多头仓位' : '空头仓位');
  void targetId;
}

let positionLabelEl: HTMLElement | null = null;
function positionLabelSet(text: string): void {
  if (!positionLabelEl) {
    positionLabelEl = document.createElement('div');
    positionLabelEl.id = 'position-float-label';
    positionLabelEl.className = 'position-float-label';
    $('chart-stage')?.appendChild(positionLabelEl);
  }
  if (!positionLabelEl) return;
  positionLabelEl.textContent = text;
  positionLabelEl.classList.add('show');
  window.clearTimeout((positionLabelEl as unknown as { _t?: number })._t);
  (positionLabelEl as unknown as { _t?: number })._t = window.setTimeout(() => {
    positionLabelEl?.classList.remove('show');
  }, 2600);
}
function positionLabelClear(): void {
  positionLabelEl?.classList.remove('show');
}

function selectTool(tool: ToolId): void {
  if (!chart || !widgetReady) return;
  const chartType = resolveToolType(tool);
  // 多 / 空仓位共用原生 riskReward：同一个 tool 再点一次回到光标；
  // 在「多头仓位」和「空头仓位」之间互换时，图表里的 drawingTool 名字不变但语义变了，必须继续处理 */
  if (tool === activeTool && (tool === 'select' || chart.getDrawingTool() === chartType)) {
    // 再次点击同一画线按钮：回到光标 */
    if (tool !== 'select') {
      chart.setDrawingTool(null);
      activeTool = 'select';
      toolbarState.activeTool = 'select';
      renderToolButtons();
      updateHint();
    }
    return;
  }
  // 如果正在回放选点状态，且用户明确选择了画线工具，则取消选点、关掉回放面板 */
  if (tool !== 'select' && replayIsPicking() && !chart.isReplayActive()) {
    try { chart.replayStop(); } catch { /* ignore */ }
    try { widget?.toggleReplay(); } catch { /* ignore */ }
    stopReplayPickingWatch();
    replayActive = false;
    updateReplayButton();
  }
  if (tool === 'select') {
    chart.setDrawingTool(null);
  } else {
    chart.setDrawingTool(chartType);
    // 确保图表有焦点，避免键盘 Esc 失效
    const host = $('chart-host');
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) active.blur();
    void host;
  }
  activeTool = tool;
  toolbarState.activeTool = tool;
  syncWidgetToolUi(tool);
  renderToolButtons();
  updateHint();
}

/**
 * TradeCanvas 的 ChartWidget 自己保存一份 `state.activeTool` 并在 updateUI() 里把它写回工具栏、
 * 快捷栏按钮，以及 `sidebar.update(state)` 的判断。我们从外部调用 chart.setDrawingTool() 时，
 * widget 不会收到状态（原生只监听自己的 handleDrawingTool），所以直接同步一份过去，
 * 否则左上角图标 / 原生快捷键的"当前工具"会停留在上一次的值。 */
function syncWidgetToolUi(tool: ToolId): void {
  const w = widget as unknown as {
    state?: { activeTool?: string | null };
    updateUI?: () => void;
    handleCancelDrawing?: () => void;
    handleDrawingTool?: (t: string) => void;
  } | null;
  if (!w || !w.state) return;
  const type = resolveToolType(tool);
  if (w.state.activeTool === type) return;
  try {
    if (type === null) {
      // 返回光标：widget 在 handleCancelDrawing 里清 activeTool 并同时 setEraserMode(false) / setZoomAreaMode(false)；
      // 但这里不能直接调它——会二次调用 chart.setDrawingTool(null)，只改 state 再刷新 UI 即可。
      w.state.activeTool = null;
    } else {
      w.state.activeTool = type;
    }
    w.updateUI?.();
  } catch { /* ignore */ }
}

function setMagnet(enabled: boolean): void {
  magnetEnabled = enabled;
  if (chart) {
    try { chart.setDrawingMagnetMode(enabled ? 'weak' : 'off'); } catch { /* ignore */ }
  }
  renderToolButtons();
  toast(enabled ? '磁吸已开启：端点会吸附到附近 K 线的 OHLC' : '磁吸已关闭', 'info', 1600);
}

function undoDrawing(): void {
  if (!chart) return;
  try {
    if (!drawingHistory || !drawingHistory.undo()) toast('没有可撤销的操作', 'info', 1400);
  } catch { /* ignore */ }
}

function redoDrawing(): void {
  if (!chart) return;
  try {
    if (!drawingHistory || !drawingHistory.redo()) toast('没有可重做的操作', 'info', 1400);
  } catch { /* ignore */ }
}

/**
 * 画线 / 编辑画线的撤销与重做快捷键（捕获阶段，先于 TradeCanvas 自己的 document 监听）：
 *   Ctrl+Z（或 ⌘Z）撤回；Ctrl+Y、Ctrl+Shift+Z 重做。
 * 输入框聚焦时让浏览器处理文字撤销；实时看盘打开时由实时看盘面板自己处理。
 */
function installUndoRedoHotkeys(): void {
  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    const mod = event.ctrlKey || event.metaKey;
    if (!mod || event.altKey) return;
    const key = event.key.toLowerCase();
    const code = event.code || '';
    const isZ = key === 'z' || code === 'KeyZ';
    const isY = key === 'y' || code === 'KeyY';
    if (!isZ && !isY) return;
    if (document.getElementById('live-overlay')) return;
    if (isJournalOpen() || closeModalTarget) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
    const active = document.activeElement as HTMLElement | null;
    // 焦点在库自带的设置弹窗 / 菜单里（不是图表本身）时不抢键
    if (active && active !== document.body && active.closest('[role="dialog"], [role="menu"], [aria-modal="true"]')) return;
    const redo = isY || event.shiftKey;
    event.preventDefault();
    event.stopPropagation();
    if (redo) redoDrawing();
    else undoDrawing();
  }, true);
}

function clearDrawings(): void {
  if (!chart) return;
  const count = chart.getDrawings().length;
  if (count === 0) {
    toast('当前没有任何画线', 'info', 1500);
    return;
  }
  if (!window.confirm(`清除 ${INSTRUMENT_MAP[activeSymbol].name} 上的全部 ${count} 条画线？\n（可用 Ctrl+Z 撤销）`)) return;
  try {
    // 先把之前还没落袋的修改记一步，避免紧挨着的「刚画完就清除」被合并成一步
    drawingHistory?.commit();
    chart.clearDrawings();
    // chart.clearDrawings() 不抛 drawingRemove 事件，也不会进库自己的撤销栈；这里手动记一步，保证 Ctrl+Z 能整批恢复
    drawingHistory?.commit();
    persistActiveLayout();
    updateStatusBar();
    toast(`已清除 ${count} 条画线`, 'info', 1800);
  } catch (error) {
    toast(`清除失败：${error instanceof Error ? error.message : String(error)}`, 'error');
  }
}

function toggleEma(): void {
  emaVisible = !emaVisible;
  updateEmaButton();
  if (!chart) return;
  ensureEma();
  const ind = chart.getActiveIndicators().find((i) => i.id === 'ema');
  if (ind) {
    try { chart.setIndicatorVisible(ind.instanceId, emaVisible); } catch { /* ignore */ }
    persistActiveLayout();
  }
}

/**
 * 选中画线后按 Delete：删掉当前选中的图元（点中图形出现控制点即选中；支持多选一次全删）。
 * 先把之前的修改单独记一步，再删、再记一步，保证 Ctrl+Z 只恢复被删的图形而不是连前面的拖动一起撤。
 */
function deleteSelectedOnChart(): boolean {
  if (!chart) return false;
  // 先把之前的修改（例如刚拖完位置）单独记一步，再删、再记一步，
  // 保证 Ctrl+Z 只恢复被删的图形，而不是连前面的拖动一起撤。
  try { drawingHistory?.commit(); } catch { /* ignore */ }
  const result = deleteSelectedDrawingsFromChart(chart);
  if (result.selected === 0) return false;
  try { drawingHistory?.commit(); } catch { /* ignore */ }
  if (result.removed === 0) {
    toast('选中的画线已锁定，无法删除', 'warn', 2000);
    return true;
  }
  try { persistActiveLayout(); } catch { /* ignore */ }
  updateStatusBar();
  toast(`已删除 ${result.removed} 条画线（Ctrl+Z 可撤销）`, 'info', 1900);
  return true;
}

/* ───────────────────────── 复盘回放 ───────────────────────── */

function toggleReplay(): void {
  if (!widget || !chart || !widgetReady) return;
  if (!datasets.has(activeSymbol)) {
    toast('当前品种还没有数据，先导入或自动更新', 'warn');
    return;
  }
  if (chart.isReplayActive()) {
    // 回放进行中不在这里退出，必须点专门的红色「退出回放」按钮
    toast('回放中：要结束请点工具栏的红色「退出回放」按钮（切周期 / 切品种不会退出）', 'info', 2800);
    return;
  }
  if (document.querySelector('.tcw-replay-bar')) {
    // 处于「点一根 K 线作为起点」的选点状态：再点一次关掉回放面板
    try { widget.toggleReplay(); } catch { /* ignore */ }
    stopReplayPickingWatch();
    clearReplaySession(activeSymbol);
    updateReplayButton();
    updateHint();
    return;
  }
  exitDrawingTool();
  try {
    widget.toggleReplay();
    startReplayPickingWatch();
    updateReplayButton();
    toast('请在图表上点一根 K 线作为回放起点（Esc 取消）', 'info', 2600);
  } catch (error) {
    toast(`无法开启回放：${error instanceof Error ? error.message : String(error)}`, 'error');
  }
}

/* ───────────────────────── 空状态 & Loading ───────────────────────── */

function refreshEmptyState(): void {
  const hasData = datasets.has(activeSymbol);
  $('empty-state').classList.toggle('hidden', hasData && widgetReady);
  if (!hasData) {
    const def = INSTRUMENT_MAP[activeSymbol];
    $('empty-title').textContent = `还没有 ${def.name}（${def.id}）的历史 K 线`;
  }
  updateReviewMiniLegend();
  refreshUpdateButtonLabel();
}

function showLoading(text: string): HTMLElement {
  const overlay = document.createElement('div');
  overlay.className = 'loading-mask show';
  overlay.innerHTML = `<div class="loading-box"><span class="spinner"></span><span>${esc(text)}</span></div>`;
  $('chart-stage').appendChild(overlay);
  return overlay;
}

/* ───────────────────────── 导入数据（模态框） ───────────────────────── */

function openImportModal(): void {
  closeModal();
  const root = $('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';

  const dsRows = INSTRUMENTS.map((def) => {
    const ds = datasets.get(def.id);
    const hidden = hiddenSymbols.has(def.id);
    const dailyMeta = ds && Array.isArray(ds.dailyBars) && ds.dailyBars.length >= 200
      ? ` · 另含长历史日线 ${ds.dailyBars.length.toLocaleString()} 根（${formatDate(ds.dailyBars[0]!.time, false)} 起）`
      : '';
    const meta = ds
      ? `${ds.bars.length.toLocaleString()} 根 ${formatIntervalSeconds(ds.sourceIntervalSec)} · ${formatDate(ds.bars[0]!.time, false)} → ${formatDate(ds.bars[ds.bars.length - 1]!.time, false)}${dailyMeta} · ${esc(ds.fileName)}`
      : '暂无数据';
    const tags = (hidden ? '<span class="tag tag-hidden">已隐藏</span>' : '') + (!ds ? '' : ds.isDemo
      ? '<span class="tag tag-demo">演示</span>'
      : ds.fileName.startsWith('MT5') ? `<span class="tag tag-mt5">MT5${ds.brokerSymbol ? ` · ${esc(ds.brokerSymbol)}` : ''}</span>`
        : ds.fileName.startsWith('币安') ? `<span class="tag tag-mt5">币安${ds.brokerSymbol ? ` · ${esc(ds.brokerSymbol)}` : ''}</span>`
          : '<span class="tag tag-csv">CSV</span>');
    return `
      <div class="ds-row${hidden ? ' is-hidden' : ''}" data-symbol="${def.id}">
        <span class="inst-dot" style="--dot:${def.color}">${def.glyph}</span>
        <div class="ds-main">
          <div class="ds-name">${def.name} <span class="ds-code">${def.id}</span> ${tags}</div>
          <div class="ds-meta${ds ? '' : ' empty'}">${meta}</div>
        </div>
        <div class="ds-actions">
          <button class="btn btn-mini" type="button" data-action="update-symbol" data-symbol="${def.id}" title="只更新 ${def.name} 的行情${MT5_LONG_DAILY_IDS.includes(def.id) ? '（首次更新还会额外拉取 3 年以上的日线历史）' : ''}">更新</button>
          <button class="btn btn-mini" type="button" data-action="toggle-hide" data-symbol="${def.id}" title="${hidden ? `在顶部标签栏显示 ${def.name}` : `隐藏 ${def.name} 的顶部标签（数据和画线保留）`}">${hidden ? '显示' : '隐藏'}</button>
          ${ds ? `<button class="icon-btn danger" type="button" data-action="delete" data-symbol="${def.id}" title="删除 ${def.name} 的数据">✕</button>` : ''}
        </div>
      </div>`;
  }).join('');

  backdrop.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="import-title">
      <div class="modal-head">
        <h3 id="import-title">数据管理</h3>
        <button class="modal-close" type="button" data-close title="关闭">×</button>
      </div>
      <div class="modal-body">
        <div class="section-title">当前品种数据</div>
        <div class="ds-list">${dsRows}</div>

        <div class="section-title">导入历史 K 线 CSV</div>
        <div class="import-box">
          <div class="import-grid">
            <label for="import-symbol">导入到品种</label>
            <select id="import-symbol">
              ${INSTRUMENTS.map((d) => `<option value="${d.id}"${d.id === activeSymbol ? ' selected' : ''}>${d.name} · ${d.id}</option>`).join('')}
            </select>
            <label for="import-mode">已有数据时</label>
            <select id="import-mode">
              <option value="replace">替换为文件中的数据</option>
              <option value="merge">合并（保留更早历史）</option>
            </select>
          </div>
          <div class="file-drop-row">
            <input type="file" id="import-file" accept=".csv,.csv.gz,.gz,text/csv" />
            <button class="btn btn-ghost" id="btn-pick-file" type="button">选择 CSV / CSV.GZ 文件…</button>
            <span class="file-name" id="import-file-name">未选择文件</span>
            <button class="btn btn-primary" id="btn-do-import" type="button" disabled>开始导入</button>
          </div>
          <div class="result-box" id="import-result" style="display:none"></div>
        </div>

        <div class="section-title">自动更新</div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-ghost" type="button" data-close>关闭</button>
      </div>
    </div>`;

  root.appendChild(backdrop);
  closeModalTarget = backdrop;

  const fileInput = backdrop.querySelector<HTMLInputElement>('#import-file')!;
  const fileNameEl = backdrop.querySelector<HTMLElement>('#import-file-name')!;
  const importBtn = backdrop.querySelector<HTMLButtonElement>('#btn-do-import')!;
  let selectedFile: File | null = null;

  backdrop.querySelector<HTMLButtonElement>('#btn-pick-file')!.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    selectedFile = fileInput.files?.[0] ?? null;
    fileNameEl.textContent = selectedFile ? `${selectedFile.name}（${(selectedFile.size / 1024).toFixed(1)} KB）` : '未选择文件';
    importBtn.disabled = !selectedFile;
  });

  importBtn.addEventListener('click', () => {
    if (!selectedFile) return;
    const symbol = backdrop.querySelector<HTMLSelectElement>('#import-symbol')!.value;
    const mode = backdrop.querySelector<HTMLSelectElement>('#import-mode')!.value as 'replace' | 'merge';
    if (!isInstrumentId(symbol)) return;
    importBtn.disabled = true;
    importBtn.textContent = '导入中…';
    const resultBox = backdrop.querySelector<HTMLElement>('#import-result')!;
    resultBox.style.display = 'block';
    resultBox.textContent = '正在解析文件…';
    void (async () => {
      try {
        const report = await importCsvInto(symbol, selectedFile!, mode);
        resultBox.textContent = report;
        toast(`已导入 ${INSTRUMENT_MAP[symbol].name}`, 'success');
      } catch (error) {
        const msg = error instanceof CsvImportError ? error.message : (error instanceof Error ? error.message : String(error));
        resultBox.textContent = `导入失败：${msg}`;
        toast(`导入失败：${msg}`, 'error', 4200);
      } finally {
        importBtn.disabled = false;
        importBtn.textContent = '开始导入';
      }
    })();
  });

  backdrop.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    if (target === backdrop || target.closest('[data-close]')) {
      closeModal();
      return;
    }
    const updateBtn = target.closest<HTMLButtonElement>('[data-action="update-symbol"]');
    if (updateBtn) {
      const symbol = updateBtn.dataset.symbol as InstrumentId;
      if (!isInstrumentId(symbol) || mt5Busy) return;
      closeModal();
      toast(`开始更新 ${INSTRUMENT_MAP[symbol].name}（${symbol}）${MT5_LONG_DAILY_IDS.includes(symbol) ? '，首次会一并拉取多年日线' : ''}`, 'info', 2600);
      void updateSingleSymbol(symbol);
      return;
    }
    const hideBtn = target.closest<HTMLButtonElement>('[data-action="toggle-hide"]');
    if (hideBtn) {
      const symbol = hideBtn.dataset.symbol as InstrumentId;
      if (!isInstrumentId(symbol)) return;
      const willHide = !hiddenSymbols.has(symbol);
      setSymbolHidden(symbol, willHide);
      toast(willHide ? `已隐藏 ${INSTRUMENT_MAP[symbol].name}（${symbol}），数据与画线保留` : `已显示 ${INSTRUMENT_MAP[symbol].name}（${symbol}）`, 'info', 2400);
      if (willHide && symbol === activeSymbol) {
        const next = fallbackVisibleSymbol(true);
        closeModal();
        if (next !== symbol) void switchSymbol(next);
        else renderInstrumentTabs();
      } else {
        renderInstrumentTabs();
        openImportModal();
      }
      return;
    }
    const delBtn = target.closest<HTMLButtonElement>('[data-action="delete"]');
    if (delBtn) {
      const symbol = delBtn.dataset.symbol as InstrumentId;
      void removeDataset(symbol);
      closeModal();
    }
  });
}

let closeModalTarget: HTMLElement | null = null;

function closeModal(): void {
  if (closeModalTarget) {
    closeModalTarget.remove();
    closeModalTarget = null;
    $('modal-root').innerHTML = '';
  }
}

/* ───────────────────────── 数据集操作 ───────────────────────── */

async function reloadActiveChart(options: { afterSymbol?: InstrumentId } = {}): Promise<void> {
  if (!widget || !chart || !widgetReady) return;
  const symbol = options.afterSymbol ?? activeSymbol;
  const isCurrent = symbol === activeSymbol;
  // 更新数据不打断回放：先把当前回放进度存档，刷新后仍停在同一根 K 线（不前进到最新）
  const replaySnap = isCurrent ? captureReplaySnapshot() : null;
  if (isCurrent) persistActiveLayout();
  suppressSave = true;
  replayTransition = true;
  const loading = showLoading('正在刷新图表…');
  try {
    if (isCurrent) {
      try { chart.replayPause(); } catch { /* ignore */ }
      const barMounted = !!document.querySelector('.tcw-replay-bar');
      if (barMounted) widget.toggleReplay();
      else if (chart.isReplayActive()) chart.replayStop();
    }
    replayActive = false;
    updateReplayButton();
    feed.invalidate();
    const ds = datasets.get(symbol);
    const tfList = availableTimeframes(INSTRUMENT_MAP[symbol], ds);
    if (isCurrent && !tfList.includes(activeTimeframe)) {
      activeTimeframe = tfList.includes('15m') ? '15m' : tfList[0] ?? '1m';
      renderTimeframes();
    }
    // 用 setSymbol + setTimeframe 重新拉取数据，不重建 ChartWidget，保留已注册事件；
    // 画线对象仍留在图表里；同时通过强制重设时间轴触发完全重绘。
    try {
      await widget.setSymbol(symbol);
      await widget.setTimeframe(activeTimeframe as TimeFrame);
    } catch { /* ignore */ }
    await new Promise((r) => window.setTimeout(r, 120));
    // 重新计算指标（EMA20 在新数据上）+ 恢复交易标记
    if (chart) {
      ensureEmaForCurrent();
      applyChartDisplayPrefs();
      applyStoredTradeMarks(symbol);
      if (replaySnap && isCurrent) {
        const ok = await restoreReplayForSymbol(symbol);
        if (!ok) {
          clearReplaySession(symbol);
          try { chart.scrollToEnd(); } catch { /* ignore */ }
        }
      } else {
        try { chart.scrollToEnd(); } catch { /* ignore */ }
      }
    }
  } finally {
    replayTransition = false;
    loading.remove();
    suppressSave = false;
    drawingHistory?.reset();
    refreshEmptyState();
    renderInstrumentTabs();
    renderTimeframes();
    updateStatusBar();
    updateReplayButton();
    updateHint();
  }
}

function ensureEmaForCurrent(): void {
  if (!chart) return;
  const active = chart.getActiveIndicators();
  const ema = active.find((ind) => ind.id === 'ema');
  if (ema) {
    try { chart.updateIndicator(ema.instanceId, { period: 20, source: 'close' }); } catch { /* ignore */ }
    try { chart.setIndicatorVisible(ema.instanceId, emaVisible); } catch { /* ignore */ }
  } else {
    try { chart.addIndicator('ema', { period: 20 }); } catch { /* ignore */ }
    const created = chart.getActiveIndicators().find((ind) => ind.id === 'ema');
    if (created) {
      try { chart.setIndicatorVisible(created.instanceId, emaVisible); } catch { /* ignore */ }
    }
  }
}

async function importCsvInto(symbol: InstrumentId, file: File, mode: 'replace' | 'merge'): Promise<string> {
  const text = await readCsvFile(file);
  const parsed = parseOhlcvCsv(text);
  // US500 只保留美盘时段（纽约 09:30–16:00）
  const incomingBars = symbol === 'US500' ? filterUsSessionBars(parsed.bars) : parsed.bars;
  const usDropped = parsed.bars.length - incomingBars.length;
  if (symbol === 'US500' && incomingBars.length < 2) {
    throw new Error(`US500 只保留${US_SESSION_LABEL}的 K 线，这份文件里美盘数据不足 2 根`);
  }
  const rawExisting = datasets.get(symbol);
  const existing = rawExisting && symbol === 'US500'
    ? { ...rawExisting, bars: filterUsSessionBars(rawExisting.bars) }
    : rawExisting;
  const incoming: StoredDataset = {
    symbol,
    sourceIntervalSec: parsed.sourceIntervalSec,
    bars: incomingBars,
    importedAt: Date.now(),
    fileName: file.name,
    digits: guessDigits(symbol, incomingBars),
  };

  let finalDataset: StoredDataset;
  let summary: string;
  if (mode === 'merge' && existing && existing.sourceIntervalSec === incoming.sourceIntervalSec) {
    const merged = mergeBars(existing.bars, incomingBars);
    finalDataset = { ...incoming, bars: merged.bars };
    summary = `合并完成：文件 ${incomingBars.length.toLocaleString()} 根，新增 ${merged.added.toLocaleString()} 根，覆盖 ${merged.updated.toLocaleString()} 根；现有 ${merged.bars.length.toLocaleString()} 根。`;
  } else {
    finalDataset = incoming;
    summary = `导入完成：共 ${incomingBars.length.toLocaleString()} 根 ${formatIntervalSeconds(parsed.sourceIntervalSec)} K 线（${formatDate(incomingBars[0]!.time, false)} → ${formatDate(incomingBars[incomingBars.length - 1]!.time, false)}）。`;
  }
  if (symbol === 'US500' && usDropped > 0) {
    summary += ` US500 只保留${US_SESSION_LABEL}的数据，已剔除 ${usDropped.toLocaleString()} 根非美盘 K 线。`;
  }
  await saveDatasetAndApply(finalDataset);
  const warnText = parsed.warnings.length > 0 ? `\n${parsed.warnings.join('\n')}` : '';
  return summary + warnText;
}

function guessDigits(symbol: InstrumentId, bars: readonly OHLCBar[]): number {
  const def = INSTRUMENT_MAP[symbol];
  // 采样最近 300 根，看价格字符串实际小数位，避免把 2 位黄金固定成 3 位。
  let maxDecimals = 0;
  const sample = bars.slice(Math.max(0, bars.length - 300));
  for (const b of sample) {
    for (const v of [b.open, b.high, b.low, b.close]) {
      const s = String(v);
      const idx = s.indexOf('.');
      if (idx >= 0) maxDecimals = Math.max(maxDecimals, s.length - idx - 1);
    }
  }
  // 浮点误差会带来多余小数位，最多取到 6 位；默认使用品种定义
  if (maxDecimals > 0 && maxDecimals <= 6) {
    // 如果小数位明显高于品种标准只是浮点噪声：例如 USDJPY 3 位，1.06653 类型
    return Math.min(6, Math.max(def.digits, maxDecimals > def.digits + 1 ? def.digits : maxDecimals));
  }
  return def.digits;
}

async function saveDatasetAndApply(dataset: StoredDataset): Promise<void> {
  await putDataset(dataset);
  datasets.set(dataset.symbol, dataset);
  feed.invalidate(dataset.symbol);
  const isCurrent = dataset.symbol === activeSymbol;
  if (isCurrent) {
    // 新数据到来：保持现有画线（若此前无数据则从空状态进入）
    await reloadActiveChart({ afterSymbol: dataset.symbol });
  } else {
    refreshEmptyState();
    renderInstrumentTabs();
    updateStatusBar();
  }
}

async function removeDataset(symbol: InstrumentId): Promise<void> {
  await deleteDataset(symbol);
  datasets.delete(symbol);
  feed.invalidate(symbol);
  // 画线布局保留：重新导入后仍能看到此前的画线 */
  const isCurrent = symbol === activeSymbol;
  if (isCurrent) {
    if (widget && chart && widgetReady) {
      if (chart.isReplayActive() || document.querySelector('.tcw-replay-bar')) {
        await exitReplayForCurrent({ clearSaved: true });
      }
      suppressSave = true;
      try {
        await widget.setSymbol(symbol);
      } catch { /* ignore */ }
      suppressSave = false;
      drawingHistory?.reset();
    }
  }
  refreshEmptyState();
  renderInstrumentTabs();
  updateStatusBar();
  toast(`已删除 ${INSTRUMENT_MAP[symbol].name} 的历史数据（画线仍保留）`, 'info', 2400);
}

/* ───────────────────────── 演示数据 ───────────────────────── */

async function loadDemoData(): Promise<void> {
  const loading = showLoading('正在生成演示数据…');
  try {
    const demos = buildDemoDatasets().map((ds) =>
      ds.symbol === 'US500' ? { ...ds, bars: filterUsSessionBars(ds.bars) } : ds,
    );
    for (const ds of demos) {
      await putDataset(ds);
      datasets.set(ds.symbol, ds);
    }
    feed.invalidate();
    toast('已加载四个品种的模拟演示行情（非真实数据）', 'info', 3000);
  } catch (error) {
    toast(`加载演示数据失败：${error instanceof Error ? error.message : String(error)}`, 'error');
  } finally {
    loading.remove();
  }
  await reloadActiveChart();
}

/* ───────────────────────── MT5 自动更新 ───────────────────────── */

interface Mt5BarTuple { }
type Mt5Bar = [number, number, number, number, number, number];

interface Mt5Response {
  ok: boolean;
  error?: string;
  code?: string;
  terminal?: { name?: string; company?: string; connected?: boolean; build?: number };
  account?: { server?: string; currency?: string; leverage?: number };
  data?: Record<string, {
    requested: string;
    symbol: string;
    digits: number;
    point: number;
    description: string;
    count: number;
    firstTime: number;
    lastTime: number;
    newestAgeHours: number;
    stale: boolean;
    bars: Mt5Bar[];
    /** 多年长历史日线（US500 只含美盘 09:30–16:00；XAUUSD / WTI 全时段；纽约 17:00 收盘口径），前端存到 dataset.dailyBars */
    dailyBars?: Mt5Bar[];
    dailyError?: string;
    dailyIntervalSec?: number;
    dailySourceIntervalSec?: number;
  }>;
  errors?: Record<string, string>;
}

/** 当前品种的数据来源：币安品种只更新币安，MT5 品种只更新 MT5 */
function activeSource(): 'mt5' | 'binance' {
  return INSTRUMENT_MAP[activeSymbol]?.source === 'binance' ? 'binance' : 'mt5';
}

/** 按钮文字/提示随当前品种的数据来源变化，避免「点币安品种却去读 MT5」的误解 */
function refreshUpdateButtonLabel(): void {
  const src = activeSource();
  const text = src === 'binance' ? '更新币安行情（1m）' : '更新 MT5 行情';
  const title = src === 'binance'
    ? '只更新当前品种：从币安拉取 1 分钟 K 线（已按 MT5 作息剔除休市），不需要打开 MT5。按住 Shift 点击 = MT5 + 币安全部品种一起更新'
    : '只更新当前品种：从本机正在运行的 MT5 读取 1 分钟 K 线（只拉缺口 + 少量重叠）；US500 / 黄金 / 原油首次更新还会额外拉取 3 年以上的日线历史（外汇不取）。按住 Shift 点击 = MT5 + 币安全部可见品种一起更新';
  const label = $('btn-mt5-label');
  if (label) label.textContent = text;
  const emptyLabel = document.querySelector('#btn-empty-mt5 span:last-child');
  if (emptyLabel) emptyLabel.textContent = text;
  for (const id of ['btn-mt5', 'btn-empty-mt5']) {
    const btn = $(id);
    if (btn) btn.title = title;
  }
}

function setMt5Busy(busy: boolean): void {
  mt5Busy = busy;
  const btns = [$('btn-mt5'), $('btn-empty-mt5')].filter(Boolean) as HTMLButtonElement[];
  for (const btn of btns) {
    if (!btn) continue;
    btn.disabled = busy;
    btn.classList.toggle('busy', busy);
  }
  const label = $('btn-mt5-label');
  const emptyLabel = document.querySelector('#btn-empty-mt5 span:last-child');
  if (busy) {
    if (label) label.textContent = '正在更新行情…';
    if (emptyLabel) emptyLabel.textContent = '正在更新行情…';
  } else {
    refreshUpdateButtonLabel();
  }
}

async function updateFromMt5(options: { force?: boolean; all?: boolean; symbols?: InstrumentId[] } = {}): Promise<void> {
  if (mt5Busy && !options.force) return;
  if (location.protocol === 'file:') {
    toast('MT5 自动更新需要通过本地服务打开：双击“启动复盘台.bat”', 'warn', 4500);
    return;
  }
  setMt5Busy(true);
  // 更新前把当前图表状态稳妥落盘 */
  persistActiveLayout();
  // 默认只更新当前品种；指定 symbols 时按指定列表（数据管理里单个品种「更新」，隐藏的也能更）；
  // 按住 Shift 点击才更新全部「可见」MT5 品种
  const onlySymbols = options.symbols && options.symbols.length > 0 ? new Set(options.symbols) : null;
  const targets = onlySymbols
    ? MT5_INSTRUMENTS.filter((d) => onlySymbols.has(d.id))
    : options.all === true
      ? visibleAmong(MT5_INSTRUMENTS)
      : MT5_INSTRUMENTS.filter((d) => d.id === activeSymbol);
  if (targets.length === 0) {
    setMt5Busy(false);
    return;
  }
  // 增量：只拉「缺口分钟数 + 少量重叠」；本地没有数据的品种仍拉满 MT5_FULL_BARS
  const nowMs = Date.now();
  const barsMap: Record<string, number> = {};
  const oversized: string[] = [];
  const longDaily: string[] = [];
  let fullCount = 0;
  for (const def of targets) {
    const existing = datasets.get(def.id);
    // 额外拉多年日线的品种：US500 只留美盘，XAUUSD / WTI 全时段；外汇暂不取
    if (MT5_LONG_DAILY_IDS.includes(def.id) && !(existing && Array.isArray(existing.dailyBars) && existing.dailyBars.length >= 200)) {
      longDaily.push(def.id);
    }
    // 演示数据不算真实历史：否则第一次更新真实行情会只拉最近几百根，把演示数据替换成一小段真实数据
    const last = existing && !existing.isDemo && existing.sourceIntervalSec === 60 && existing.bars.length > 0
      ? existing.bars[existing.bars.length - 1]!.time
      : null;
    if (last == null) {
      barsMap[def.id] = MT5_FULL_BARS;
      fullCount++;
      continue;
    }
    const missing = Math.ceil((nowMs - last) / 60_000);
    if (missing + MT5_OVERLAP_MIN > MT5_FULL_BARS) oversized.push(def.name);
    barsMap[def.id] = Math.max(MT5_MIN_BARS, Math.min(MT5_FULL_BARS, missing + MT5_OVERLAP_MIN));
  }
  const loadingText = fullCount === targets.length
    ? `正在从本机 MT5 读取 ${targets.map((d) => d.name).join('、')} 的 1 分钟 K 线（约 60,000 根）…`
    : `正在从本机 MT5 补齐 ${targets.map((d) => d.name).join('、')} 的最新 1 分钟 K 线（只拉缺口 + 3 小时重叠）…`;
  const longDailyNames = targets.filter((d) => longDaily.includes(d.id)).map((d) => d.name).join('、');
  const loading = showLoading(longDaily.length > 0 ? `${loadingText.replace(/…$/, '')}，并额外读取 ${longDailyNames} 的多年日线（约 3–6 年）…` : loadingText);
  const startedAt = performance.now();
  try {
    const response = await fetch('/api/mt5/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bars: MT5_FULL_BARS, barsMap, symbols: targets.map((d) => d.id), longDaily }),
    });
    let payload: Mt5Response;
    try {
      payload = (await response.json()) as Mt5Response;
    } catch {
      throw new Error(`本地服务返回异常（HTTP ${response.status}）。请确认是通过“启动复盘台.bat”打开的。`);
    }
    if (!payload.ok && (!payload.data || Object.keys(payload.data).length === 0)) {
      throw new Error(payload.error || 'MT5 没有返回任何数据');
    }

    const result = payload.data ?? {};
    const errors = payload.errors ?? {};
    const updated: string[] = [];
    const skipped: string[] = [];
    let touchedActive = false;

    for (const def of targets) {
      const item = result[def.id];
      if (!item || !Array.isArray(item.bars) || item.bars.length === 0) {
        skipped.push(`${def.name}${errors[def.id] ? `（${errors[def.id]}）` : ''}`);
        continue;
      }
      const rawIncoming: OHLCBar[] = item.bars.map((tuple) => ({
        time: Number(tuple[0]),
        open: Number(tuple[1]),
        high: Number(tuple[2]),
        low: Number(tuple[3]),
        close: Number(tuple[4]),
        volume: Number(tuple[5] ?? 0),
      })).filter((b) => Number.isFinite(b.time) && Number.isFinite(b.open));
      // US500 只保留美盘（纽约 09:30–16:00）
      const incoming: OHLCBar[] = def.id === 'US500' ? filterUsSessionBars(rawIncoming) : rawIncoming;

      if (incoming.length < 2) {
        skipped.push(`${def.name}（MT5 返回的有效 K 线不足${def.id === 'US500' ? '（只保留美盘时段）' : ''}）`);
        continue;
      }

      const dailyIncoming: OHLCBar[] = Array.isArray(item.dailyBars)
        ? item.dailyBars.map((tuple) => ({
            time: Number(tuple[0]),
            open: Number(tuple[1]),
            high: Number(tuple[2]),
            low: Number(tuple[3]),
            close: Number(tuple[4]),
            volume: Number(tuple[5] ?? 0),
          })).filter((b) => Number.isFinite(b.time) && Number.isFinite(b.open))
        : [];

      const existingRaw = datasets.get(def.id);
      // 演示数据（24 小时假 K 线）不参与合并：第一次拉真实行情时直接替换掉，避免假数据残留
      const existingNoDemo = existingRaw && !existingRaw.isDemo ? existingRaw : undefined;
      const existing = existingNoDemo && def.id === 'US500'
        ? { ...existingNoDemo, bars: filterUsSessionBars(existingNoDemo.bars) }
        : existingNoDemo;
      let bars: OHLCBar[];
      let added = 0;
      let updatedCount = 0;
      if (existing) {
        const merged = mergeBars(existing.bars, incoming);
        bars = merged.bars;
        added = merged.added;
        updatedCount = merged.updated;
      } else {
        bars = incoming;
        updatedCount = incoming.length;
      }

      const dailyBars = dailyIncoming.length >= 200 ? dailyIncoming : existingRaw?.dailyBars;
      const dailyBarsUpdatedAt = dailyIncoming.length >= 200 ? Date.now() : existingRaw?.dailyBarsUpdatedAt;
      const dataset: StoredDataset = {
        symbol: def.id,
        sourceIntervalSec: 60,
        bars,
        importedAt: Date.now(),
        fileName: 'MT5 自动更新',
        isDemo: false,
        digits: item.digits ?? existingRaw?.digits ?? def.digits,
        brokerSymbol: item.symbol,
        timeBase: 'utc',
        ...(dailyBars && dailyBars.length >= 200 ? { dailyBars, dailyBarsUpdatedAt } : {}),
      };
      await putDataset(dataset);
      datasets.set(def.id, dataset);
      if (def.id === activeSymbol) touchedActive = true;
      const dailyNote = dailyIncoming.length >= 200
        ? `；含长历史日线 ${dailyIncoming.length.toLocaleString()} 根（${formatDate(dailyIncoming[0]!.time, false)} 起）`
        : (item.dailyError && MT5_LONG_DAILY_IDS.includes(def.id) ? `；长历史日线拉取失败：${item.dailyError}` : '');
      updated.push(`${def.name} ${def.id}（${item.symbol}：新增 ${added.toLocaleString()} 根，更新 ${updatedCount.toLocaleString()} 根${def.id === 'US500' ? '，仅美盘' : ''}${dailyNote}）${item.stale ? ' [提示：MT5 历史不是最新]' : ''}`);
    }
    feed.invalidate();

    if (updated.length > 0) {
      if (touchedActive && !deferChartReload) {
        await reloadActiveChart();
      } else {
        renderInstrumentTabs();
        updateStatusBar();
      }
      toast(`MT5 数据已更新（${Math.round(performance.now() - startedAt) / 1000}s）：${updated.join('；')}`, 'success', 5200);
    }
    if (oversized.length > 0) {
      toast(`以下品种缺口超过 ${MT5_FULL_BARS.toLocaleString()} 根，已按上限拉取，可能仍有缺口：${oversized.join('、')}`, 'warn', 6000);
    }
    if (skipped.length > 0) {
      toast(`以下品种未更新：${skipped.join('；')}`, 'warn', 5200);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    toast(`自动更新失败：${message}`, 'error', 5600);
  } finally {
    loading.remove();
    setMt5Busy(false);
  }
}

/* ───────────────────────── 币安行情更新（1 分钟，已剔除周六周日） ───────────────────────── */

/** 币安品种的源 K 线周期：1 分钟（图表可切 1m/5m/15m/30m/1h/4h/1d） */
const BINANCE_INTERVAL = '1m';
const BINANCE_INTERVAL_SEC = 60;
/** 币安历史回溯天数（1m 约 37 万根/品种，剔除周末后） */
const BINANCE_HISTORY_DAYS = 365;
/** 会额外拉取多年日线（3 年以上）的 MT5 品种；外汇（EURUSD / USDJPY）暂不取 */
const MT5_LONG_DAILY_IDS: readonly InstrumentId[] = ['US500', 'XAUUSD', 'WTI'];
/** MT5 每个品种全量拉取的根数上限 */
const MT5_FULL_BARS = 60000;
/** MT5 增量更新时至少拉多少根 */
const MT5_MIN_BARS = 500;
/** MT5 增量更新的重叠分钟数：多拉一小段，覆盖 MT5 对最近 K 线的修正，方便和已有数据对齐 */
const MT5_OVERLAP_MIN = 180;
/** 币安增量更新的重叠毫秒数（2 小时）：重叠部分以新数据为准，覆盖交易所对最近 K 线的修正 */
const BINANCE_OVERLAP_MS = 2 * 3600 * 1000;
/** 两个来源同时更新时，先各自拉取合并，最后统一重载一次图表 */
let deferChartReload = false;

interface BinanceResponse {
  ok: boolean;
  data?: Record<string, {
    symbol: string;
    interval: string;
    count: number;
    firstTime: number | null;
    lastTime: number | null;
    bars: [number, number, number, number, number, number][];
  }>;
  errors?: Record<string, string>;
}

async function updateFromBinance(options: { all?: boolean; symbols?: InstrumentId[] } = {}): Promise<void> {
  if (location.protocol === 'file:') {
    toast('币安行情更新需要通过本地服务打开：双击“启动复盘台.bat”', 'warn', 4500);
    return;
  }
  // 默认只更新当前品种；指定 symbols 时按指定列表；按住 Shift 点击才更新全部「可见」币安品种
  const onlySymbols = options.symbols && options.symbols.length > 0 ? new Set(options.symbols) : null;
  const targets = onlySymbols
    ? BINANCE_INSTRUMENTS.filter((d) => onlySymbols.has(d.id))
    : options.all === true
      ? visibleAmong(BINANCE_INSTRUMENTS)
      : BINANCE_INSTRUMENTS.filter((d) => d.id === activeSymbol);
  if (targets.length === 0) return;
  const names = targets.map((d) => d.binanceSymbol ?? d.id).join(' / ');
  const isFull = targets.some((def) => {
    const existing = datasets.get(def.id);
    return !existing || existing.sourceIntervalSec !== BINANCE_INTERVAL_SEC || existing.bars.length === 0;
  });
  const loading = showLoading(
    isFull
      ? `正在从币安拉取 ${names} 的 1 分钟 K 线（已按 MT5 作息剔除周末与每日休市，首次全量约 2–3 分钟，之后增量只要几秒）…`
      : `正在从币安补齐 ${names} 的最新 1 分钟 K 线（已按 MT5 作息剔除休市时段）…`,
  );
  const startedAt = performance.now();
  try {
    const now = Date.now();
    const fromMap: Record<string, number> = {};
    for (const def of targets) {
      const existing = datasets.get(def.id);
      if (existing && !existing.isDemo && existing.sourceIntervalSec === BINANCE_INTERVAL_SEC && existing.bars.length > 0) {
        // 多回溯 2 小时：重叠部分以新数据为准（mergeBars 覆盖同时间戳），顺带修正最近几根 K 线
        fromMap[def.id] = Math.max(0, existing.bars[existing.bars.length - 1]!.time - BINANCE_OVERLAP_MS);
      }
    }
    const response = await fetch('/api/binance/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbols: targets.map((d) => d.binanceSymbol ?? d.id),
        interval: BINANCE_INTERVAL,
        from: now - BINANCE_HISTORY_DAYS * 24 * 3600 * 1000,
        fromMap,
      }),
    });
    let payload: BinanceResponse;
    try {
      payload = (await response.json()) as BinanceResponse;
    } catch {
      throw new Error(`本地服务返回异常（HTTP ${response.status}）。请确认是通过“启动复盘台.bat”打开的。`);
    }
    const result = payload.data ?? {};
    const errors = payload.errors ?? {};
    const updated: string[] = [];
    const skipped: string[] = [];
    let touchedActive = false;

    for (const def of targets) {
      const item = result[def.id];
      if (!item || !Array.isArray(item.bars)) {
        skipped.push(`${def.name}${errors[def.id] ? `（${errors[def.id]}）` : '（没有返回数据）'}`);
        continue;
      }
      const incoming: OHLCBar[] = item.bars.map((tuple) => ({
        time: Number(tuple[0]),
        open: Number(tuple[1]),
        high: Number(tuple[2]),
        low: Number(tuple[3]),
        close: Number(tuple[4]),
        volume: Number(tuple[5] ?? 0),
      })).filter((b) => Number.isFinite(b.time) && Number.isFinite(b.open));
      const existing = datasets.get(def.id);
      // 演示数据不参与合并，第一次拉币安真实行情时直接替换
      const hasExisting = !!existing && !existing.isDemo && existing.sourceIntervalSec === BINANCE_INTERVAL_SEC && existing.bars.length > 0;
      let bars = incoming;
      let added = incoming.length;
      if (hasExisting && existing) {
        const merged = mergeBars(existing.bars, incoming);
        bars = merged.bars;
        added = merged.added;
      }
      // 口径变更后清掉已入库的休市 K 线（周末 + 黄金每日 23:57–01:02），保证和 MT5 对齐
      const binanceSymbol = def.binanceSymbol ?? def.id;
      const beforeTrim = bars.length;
      bars = bars.filter((bar) => !isMt5Closed(bar.time, binanceSymbol));
      const trimmed = beforeTrim - bars.length;
      if (incoming.length === 0 && trimmed === 0) {
        skipped.push(`${def.name}（没有新的 K 线）`);
        continue;
      }
      if (trimmed > 0) added = Math.max(0, added - trimmed);
      const dataset: StoredDataset = {
        symbol: def.id,
        sourceIntervalSec: BINANCE_INTERVAL_SEC,
        bars,
        importedAt: Date.now(),
        fileName: '币安自动更新',
        isDemo: false,
        digits: def.digits,
        brokerSymbol: def.binanceSymbol ?? def.id,
        timeBase: 'utc',
      };
      await putDataset(dataset);
      datasets.set(def.id, dataset);
      if (def.id === activeSymbol) touchedActive = true;
      const trimNote = trimmed > 0 ? `，按 MT5 作息清理 ${trimmed.toLocaleString()} 根休市 K 线` : '';
      updated.push(`${def.name}（新增 ${added.toLocaleString()} 根${trimNote}，现有 ${bars.length.toLocaleString()} 根）`);
    }
    feed.invalidate();
    if (deferChartReload) {
      renderInstrumentTabs();
      updateStatusBar();
    } else if (touchedActive) {
      await reloadActiveChart();
    } else {
      renderInstrumentTabs();
      updateStatusBar();
    }
    if (updated.length > 0) {
      toast(`币安行情已更新（${Math.round(performance.now() - startedAt) / 1000}s）：${updated.join('；')}`, 'success', 4200);
    }
    if (skipped.length > 0) {
      toast(`币安以下品种未更新：${skipped.join('；')}`, 'warn', 5200);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    toast(`币安行情更新失败：${message}`, 'error', 5600);
  } finally {
    loading.remove();
  }
}

/** 「更新行情」：只更新当前品种（按它的数据来源走币安或 MT5）；按住 Shift 点击 = 全部品种 + 两个来源并行 */
/** 只更新指定一个品种（数据管理弹窗每行的「更新」按钮；隐藏的品种也能单独更新） */
async function updateSingleSymbol(symbol: InstrumentId): Promise<void> {
  if (mt5Busy) return;
  const def = INSTRUMENT_MAP[symbol];
  if (def.source === 'binance') {
    setMt5Busy(true);
    try {
      await updateFromBinance({ symbols: [symbol] });
    } finally {
      setMt5Busy(false);
    }
  } else {
    await updateFromMt5({ force: true, symbols: [symbol] });
  }
}

async function updateAllData(options: { all?: boolean } = {}): Promise<void> {
  if (mt5Busy) return;
  setMt5Busy(true);
  persistActiveLayout();
  try {
    const all = options.all === true;
    const src = activeSource();
    const runBinance = all || src === 'binance';
    const runMt5 = all || src === 'mt5';
    if (runBinance && runMt5) {
      // 全部更新：两个来源同时拉取（服务端是两个互不相干的接口），各自合并入库，最后统一重载一次图表
      deferChartReload = true;
      try {
        await Promise.all([updateFromBinance({ all: true }), updateFromMt5({ force: true, all: true })]);
      } finally {
        deferChartReload = false;
      }
      feed.invalidate();
      await reloadActiveChart();
    } else {
      if (runBinance) await updateFromBinance({ all });
      if (runMt5) await updateFromMt5({ force: true, all });
    }
  } finally {
    setMt5Busy(false);
  }
}

/* ───────────────────────── 交易复盘工具（内嵌） ───────────────────────── */

const REVIEW_TOOL_URL = 'http://127.0.0.1:8770/';
let reviewToolStarting = false;

function closeReviewTool(): void {
  const root = document.getElementById('review-tool-root');
  if (root) root.innerHTML = '';
  document.removeEventListener('keydown', onReviewToolKeydown);
}

function onReviewToolKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') closeReviewTool();
}

async function ensureReviewTool(root: HTMLElement): Promise<void> {
  if (reviewToolStarting) return;
  reviewToolStarting = true;
  const body = () => root.querySelector<HTMLElement>('#rt-body');
  try {
    let payload: { running?: boolean } = {};
    try {
      const res = await fetch('/api/review-tool/status', { cache: 'no-store' });
      payload = await res.json() as { running?: boolean };
    } catch { /* ignore */ }
    if (!payload.running) {
      const box = body();
      if (box) box.innerHTML = '<div class="review-tool-status"><span class="spinner"></span>正在启动交易复盘工具（约 1–3 秒）…</div>';
      const res = await fetch('/api/review-tool/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const started = await res.json().catch(() => ({})) as { ok?: boolean; running?: boolean; error?: string };
      if (!res.ok || !started.running) throw new Error(started.error || `启动失败（HTTP ${res.status}）`);
    }
    if (!root.querySelector('.review-tool-shell')) return; // 加载期间用户已关闭
    const box = body();
    if (box) {
      box.innerHTML = `<iframe id="rt-frame" class="review-tool-frame" src="${REVIEW_TOOL_URL}" title="交易复盘工具" allow="clipboard-read; clipboard-write"></iframe>`;
      const frame = box.querySelector<HTMLIFrameElement>('#rt-frame');
      frame?.addEventListener('error', () => {
        const b = body();
        if (b) b.innerHTML = '<div class="review-tool-error"><b>内嵌页面加载失败</b><p>交易复盘工具没有响应，请点右上角「刷新」重试。</p></div>';
      });
    }
  } catch (error) {
    const box = body();
    const message = error instanceof Error ? error.message : String(error);
    if (box) {
      box.innerHTML = `<div class="review-tool-error">
        <b>交易复盘工具没能启动</b>
        <p>${esc(message)}</p>
        <button class="btn btn-primary" id="rt-retry" type="button">重试启动</button>
      </div>`;
      box.querySelector('#rt-retry')?.addEventListener('click', () => void ensureReviewTool(root));
    }
  } finally {
    reviewToolStarting = false;
  }
}

async function openReviewTool(): Promise<void> {
  const root = document.getElementById('review-tool-root');
  if (!root) return;
  if (root.firstElementChild) return;
  root.innerHTML = `
    <div class="review-tool-backdrop" id="rt-backdrop">
      <div class="review-tool-shell" role="dialog" aria-modal="true" aria-label="交易复盘工具">
        <div class="review-tool-head">
          <div class="review-tool-title">
            <span class="review-tool-dot"></span>
            <b>交易复盘工具</b>
          </div>
          <div class="review-tool-actions">
            <button class="btn btn-ghost" id="rt-reload" type="button" title="重新加载内嵌页面">刷新</button>
            <button class="btn btn-ghost" id="rt-open-tab" type="button" title="在浏览器新标签页打开">新标签页打开</button>
            <button class="btn btn-ghost" id="rt-close" type="button">关闭</button>
          </div>
        </div>
        <div class="review-tool-body" id="rt-body"><div class="review-tool-status"><span class="spinner"></span>正在连接交易复盘工具…</div></div>
      </div>
    </div>`;
  root.querySelector('#rt-close')?.addEventListener('click', closeReviewTool);
  root.querySelector('#rt-backdrop')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeReviewTool();
  });
  root.querySelector('#rt-reload')?.addEventListener('click', () => {
    const frame = root.querySelector<HTMLIFrameElement>('#rt-frame');
    if (frame) frame.src = `${REVIEW_TOOL_URL}?t=${Date.now()}`;
    else void ensureReviewTool(root);
  });
  root.querySelector('#rt-open-tab')?.addEventListener('click', () => window.open(REVIEW_TOOL_URL, '_blank'));
  document.addEventListener('keydown', onReviewToolKeydown);
  await ensureReviewTool(root);
}

/* ───────────────────────── 事件绑定 ───────────────────────── */

function loadCollapsedGroups(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_GROUPS_KEY);
    if (raw) return new Set(JSON.parse(raw) as string[]);
  } catch { /* ignore */ }
  return new Set();
}

function saveCollapsedGroups(collapsed: Set<string>): void {
  try {
    localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify([...collapsed]));
  } catch { /* ignore */ }
}

/* ───────────────────────── 左侧画图栏收起 / 展开 ───────────────────────── */

let drawbarCollapsed = false;

function applyDrawerCollapsed(collapsed: boolean): void {
  drawbarCollapsed = collapsed;
  const drawbar = $('drawbar');
  const restore = $('drawbar-restore');
  if (drawbar) drawbar.classList.toggle('collapsed', collapsed);
  if (restore) restore.classList.toggle('show', collapsed);
  try { localStorage.setItem(DRAWER_COLLAPSED_KEY, collapsed ? '1' : '0'); } catch { /* ignore */ }
  // 图表容器尺寸变化后通知引擎重新布局
  window.dispatchEvent(new Event('resize'));
}

function initDrawer(): void {
  let collapsed = false;
  try { collapsed = localStorage.getItem(DRAWER_COLLAPSED_KEY) === '1'; } catch { /* ignore */ }
  drawbarCollapsed = collapsed;
  const drawbar = $('drawbar');
  if (drawbar) drawbar.classList.toggle('collapsed', collapsed);
  const restore = $('drawbar-restore');
  if (restore) {
    restore.classList.toggle('show', collapsed);
    restore.addEventListener('click', () => applyDrawerCollapsed(false));
  }
}

/**
 * 构建 TV 风格的左侧工具栏：按“线条 / 斐波那契 / 预测 / 通道与箱体 / 标注 / 测量与画笔”分组列出全部工具，
 * 每组可折叠，折叠状态记在 localStorage。最常用的工具改放到右侧悬浮快捷栏（#favorites-bar）。 */
function buildDrawbar(): void {
  const groupsBox = $('tool-groups');
  if (!groupsBox) return;

  const collapsed = loadCollapsedGroups();

  const makeButton = (id: ToolId, extraClass = '', opts: { picker?: boolean } = {}): HTMLButtonElement => {
    // longPosition / shortPosition 共用原生 riskReward 的渲染，名字与图标按各自语义显示
    const meta = TOOL_MAP[id];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `tool-btn ${extraClass}`.trim();
    btn.dataset.tool = id;
    btn.title = meta ? meta.title : id;
    btn.setAttribute('aria-label', meta ? meta.label : id);
    btn.setAttribute('aria-pressed', String(id === activeTool));
    btn.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${meta?.icon ?? '<circle cx="12" cy="12" r="6" />'}</svg>`;
    btn.addEventListener('click', () => selectTool(id));
    void opts;
    return btn;
  };

  // 分组
  groupsBox.innerHTML = '';
  // 头部：标题 + 收起按钮
  const headBar = document.createElement('div');
  headBar.className = 'tool-groups-head';
  const headTitle = document.createElement('span');
  headTitle.className = 'tool-groups-title';
  headTitle.textContent = '画线工具';
  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'tool-groups-collapse';
  collapseBtn.id = 'btn-collapse-drawbar';
  collapseBtn.title = '收起左侧画图栏（隐藏侧栏，图表更宽）';
  collapseBtn.setAttribute('aria-label', '收起左侧画图栏');
  collapseBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>';
  collapseBtn.addEventListener('click', () => applyDrawerCollapsed(true));
  headBar.appendChild(headTitle);
  headBar.appendChild(collapseBtn);
  groupsBox.appendChild(headBar);

  expandGroupForTool = (tool) => {
    const btn = groupsBox.querySelector<HTMLButtonElement>(`.tool-btn[data-tool="${tool}"]`);
    if (!btn) return;
    const group = btn.closest<HTMLElement>('.tool-group');
    if (!group) return;
    if (group.dataset.collapsed === 'true') {
      group.dataset.collapsed = 'false';
      group.querySelector<HTMLButtonElement>('.tool-group-head')?.setAttribute('aria-expanded', 'true');
    }
    const set = loadCollapsedGroups();
    if (group.dataset.group && set.delete(group.dataset.group)) saveCollapsedGroups(set);
  };
  for (const group of TOOL_GROUPS) {
    const section = document.createElement('section');
    section.className = 'tool-group';
    const isCollapsed = collapsed.has(group.label);
    section.dataset.group = group.label;
    section.dataset.collapsed = String(isCollapsed);

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'tool-group-head';
    head.title = `${group.label}（${group.items.length} 个工具，点击折叠/展开）`;
    head.setAttribute('aria-expanded', String(!isCollapsed));
    head.innerHTML = `
      <svg class="tg-chevron" viewBox="0 0 24 24" width="9" height="9" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg>
      <span class="tg-label">${esc(group.label)}</span>
    `;
    head.addEventListener('click', () => {
      const next = section.dataset.collapsed !== 'true';
      section.dataset.collapsed = String(next);
      head.setAttribute('aria-expanded', String(!next));
      const set = loadCollapsedGroups();
      if (next) set.add(group.label);
      else set.delete(group.label);
      saveCollapsedGroups(set);
    });
    section.appendChild(head);

    const items = document.createElement('div');
    items.className = 'tool-group-items';
    for (const meta of group.items) {
      items.appendChild(makeButton(meta.id));
    }
    section.appendChild(items);
    groupsBox.appendChild(section);
  }

  buildFavoritesBar();
}

/* ───────────────────────── 右侧悬浮快捷画图栏（TV 星标收藏） ───────────────────────── */

function loadFavoriteIds(): ToolId[] {
  try {
    const raw = localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const ids = parsed.filter((id): id is ToolId => typeof id === 'string' && !!TOOL_MAP[id] && id !== 'select');
        return Array.from(new Set(ids));
      }
    }
  } catch { /* ignore */ }
  return [...DEFAULT_FAVORITE_TOOL_IDS];
}

function saveFavoriteIds(): void {
  try {
    localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(favoriteToolIds));
  } catch { /* ignore */ }
}

function loadFavoritesVisible(): boolean {
  try {
    const raw = localStorage.getItem(FAVORITES_BAR_VISIBLE_KEY);
    if (raw === '0') return false;
    if (raw === '1') return true;
  } catch { /* ignore */ }
  return true;
}

function saveFavoritesVisible(): void {
  try {
    localStorage.setItem(FAVORITES_BAR_VISIBLE_KEY, favoritesBarVisible ? '1' : '0');
  } catch { /* ignore */ }
}

function favoritesNeedFixing(): boolean {
  try { return localStorage.getItem('trade-review-desk:favorites-bar-fix-1') !== '1'; } catch { return false; }
}

function favoriteIcon(id: ToolId): string {
  return TOOL_MAP[id]?.icon ?? '<circle cx="12" cy="12" r="6" />';
}

function favoriteLabel(id: ToolId): string {
  return TOOL_MAP[id]?.label ?? id;
}

function favoriteTitle(id: ToolId): string {
  return TOOL_MAP[id]?.title ?? id;
}

function sameFavoriteIds(a: readonly ToolId[], b: readonly ToolId[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** 快捷栏里的按钮（带星标：点小星星移除） */
function makeFavoriteChip(id: ToolId): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'fav-chip';
  btn.dataset.tool = id;
  btn.draggable = favoritesEditMode;
  btn.title = `${favoriteTitle(id)} · 点击使用${favoritesEditMode ? '，拖到别处调整顺序' : ''}`;
  btn.setAttribute('aria-label', `${favoriteLabel(id)}（快捷画图栏）`);
  // 快捷栏图标上不再放“悬停小星星移除”：移除统一走顶部 ＋ 面板，避免误触
  btn.innerHTML =
    `<span class="fav-chip-icon"><svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${favoriteIcon(id)}</svg></span>`;
  const main = btn.querySelector<HTMLElement>('.fav-chip-icon')!;
  main.addEventListener('click', () => {
    if (favoritesEditMode) return;
    selectTool(id);
  });
  if (favoritesEditMode) {
    btn.classList.add('editing');
    btn.draggable = false;
  }
  return btn;
}

function renderFavoritesBar(): void {
  const bar = favoritesBarEl;
  if (!bar) return;
  bar.innerHTML = '';
  bar.classList.toggle('collapsed', !favoritesBarVisible);
  bar.classList.toggle('editing', favoritesEditMode);

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'fav-bar-toggle';
  toggle.id = 'fav-bar-toggle';
  toggle.title = favoritesBarVisible ? '收起快捷画图栏' : '展开快捷画图栏';
  toggle.setAttribute('aria-expanded', String(favoritesBarVisible));
  toggle.innerHTML =
    `<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" stroke="none" aria-hidden="true"><path d="${favoritesBarVisible ? 'M9 5l8 7-8 7z' : 'M15 5l-8 7 8 7z'}"/></svg>` +
    '';
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    favoritesBarVisible = !favoritesBarVisible;
    favoritesEditMode = false;
    saveFavoritesVisible();
    renderFavoritesBar();
  });
  bar.appendChild(toggle);

  if (!favoritesBarVisible) return;

  const head = document.createElement('div');
  head.className = 'fav-bar-head';
  head.innerHTML = `<span class="fav-bar-title" title="常用画图工具（星标收藏）">快捷画图</span>`;
  const actions = document.createElement('div');
  actions.className = 'fav-bar-actions';

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'fav-bar-action';
  addBtn.id = 'fav-btn-add';
  addBtn.title = '增删快捷画图栏工具（星标点亮=在栏里）';
  addBtn.innerHTML = '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openFavoritePicker();
  });
  actions.appendChild(addBtn);

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = `fav-bar-action${favoritesEditMode ? ' active' : ''}`;
  editBtn.id = 'fav-btn-edit';
  editBtn.title = favoritesEditMode ? '完成编辑' : '编辑：拖动调整顺序';
  editBtn.innerHTML = favoritesEditMode
    ? '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7"/></svg>'
    : '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19.5 8.5a2.1 2.1 0 00-3-3L5 17z"/><path d="M14.5 7l3 3"/></svg>';
  editBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    favoritesEditMode = !favoritesEditMode;
    renderFavoritesBar();
  });
  actions.appendChild(editBtn);
  head.appendChild(actions);
  bar.appendChild(head);

  const list = document.createElement('div');
  list.className = 'fav-bar-list';
  list.setAttribute('role', 'toolbar');
  list.setAttribute('aria-label', '常用画图工具');

  if (favoriteToolIds.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'fav-bar-empty';
    empty.innerHTML = '<span>还没有收藏<br>点上方 ＋ 添加</span>';
    list.appendChild(empty);
  }
  for (const id of favoriteToolIds) {
    const chip = makeFavoriteChip(id);
    applyFavoritesDrag(chip);
    list.appendChild(chip);
  }
  markFavoriteChipsActive();

  // 编辑模式：拖动排序
  list.addEventListener('dragover', (ev) => {
    if (!favoritesEditMode || !favoritesDragId) return;
    ev.preventDefault();
    const target = (ev.target as HTMLElement | null)?.closest<HTMLElement>('.fav-chip');
    const dragging = list.querySelector<HTMLElement>('.fav-chip.dragging');
    if (!target || !dragging || target.classList.contains('dragging')) return;
    const rect = target.getBoundingClientRect();
    const before = ev.clientY < rect.top + rect.height / 2;
    if (before) target.parentElement?.insertBefore(dragging, target);
    else target.parentElement?.insertBefore(dragging, target.nextSibling);
  });
  list.addEventListener('drop', (ev) => ev.preventDefault());
  list.addEventListener('dragend', () => {
    if (!favoritesEditMode || !favoritesDragId) return;
    favoritesDragId = null;
    const order = Array.from(list.querySelectorAll<HTMLElement>('.fav-chip')).map((el) => el.dataset.tool as ToolId);
    favoriteToolIds = order;
    saveFavoriteIds();
    renderFavoritesBar();
  });
  bar.appendChild(list);
}

function applyFavoritesDrag(el: HTMLElement): void {
  el.addEventListener('dragstart', (ev) => {
    if (!favoritesEditMode) {
      ev.preventDefault();
      return;
    }
    const id = el.dataset.tool as ToolId;
    favoritesDragId = id;
    el.classList.add('dragging');
    ev.dataTransfer?.setData('text/plain', id);
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move';
  });
  el.addEventListener('dragend', () => el.classList.remove('dragging'));
}

/** 仅切换快捷栏按钮的选中高亮（不重建 DOM，保持悬停/焦点/拖拽状态） */
function markFavoriteChipsActive(): void {
  if (!favoritesBarEl) return;
  favoritesBarEl.querySelectorAll<HTMLElement>('.fav-chip').forEach((chip) => {
    const on = chip.dataset.tool === activeTool;
    chip.classList.toggle('active', on);
    chip.setAttribute('aria-pressed', String(on));
  });
}

function addFavorite(id: ToolId): void {
  if (!TOOL_MAP[id] || id === 'select') return;
  if (!favoriteToolIds.includes(id)) {
    favoriteToolIds.push(id);
    saveFavoriteIds();
    renderFavoritesBar();
    updateFavoritePickerState();
  }
}

function removeFavorite(id: ToolId): void {
  favoriteToolIds = favoriteToolIds.filter((x) => x !== id);
  saveFavoriteIds();
  renderFavoritesBar();
  updateFavoritePickerState();
}

function updateFavoritePickerState(): void {
  document.querySelectorAll<HTMLElement>('.fav-pick-item').forEach((item) => {
    const on = favoriteToolIds.includes(item.dataset.tool as ToolId);
    item.classList.toggle('on', on);
    item.setAttribute('aria-pressed', String(on));
  });
  const count = document.querySelector<HTMLElement>('#fav-picker-count');
  if (count) count.textContent = String(favoriteToolIds.length);
}

/** 打开“添加到快捷栏”的面板（悬浮在快捷栏左侧，点外面或 Esc 关闭）。 */
function openFavoritePicker(): void {
  const existing = document.getElementById('favorites-picker');
  if (existing) {
    existing.remove();
    return;
  }
  favoritesEditMode = false;
  renderFavoritesBar();

  const panel = document.createElement('div');
  panel.id = 'favorites-picker';
  panel.className = 'favorites-picker';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', '添加到快捷画图栏');
  panel.innerHTML = `
    <div class="fav-picker-head">
      <div><b>选择要放进快捷画图栏的工具</b><span>点一下加入或移除，已选 <b id="fav-picker-count">${favoriteToolIds.length}</b> 个</span></div>
      <button type="button" class="fav-picker-close" id="fav-picker-close" title="关闭（Esc）">×</button>
    </div>
    <div class="fav-picker-body"></div>
  `;
  const body = panel.querySelector<HTMLElement>('.fav-picker-body')!;
  for (const group of TOOL_GROUPS) {
    if (group.items.length === 0) continue;
    const sec = document.createElement('section');
    sec.className = 'fav-picker-group';
    sec.dataset.group = group.label;
    const h = document.createElement('div');
    h.className = 'fav-picker-group-title';
    h.textContent = `${group.label} · ${group.items.length}`;
    sec.appendChild(h);
    const grid = document.createElement('div');
    grid.className = 'fav-picker-items';
    grid.dataset.layout = 'flow';
    for (const meta of group.items) {
      const on = favoriteToolIds.includes(meta.id);
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `fav-pick-item${on ? ' on' : ''}`;
      item.dataset.tool = meta.id;
      item.title = meta.title;
      item.setAttribute('aria-pressed', String(on));
      item.innerHTML =
        `<span class="fav-pick-icon"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${meta.icon}</svg></span>` +
        `<span class="fav-pick-label">${esc(meta.label)}</span>` +
        `<span class="fav-pick-star" aria-hidden="true"><svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round"><path d="M12 2.6l2.9 6 6.5.9-4.7 4.6 1.1 6.5L12 17.5l-5.8 3.1 1.1-6.5L2.6 9.5l6.5-.9z"/></svg></span>`;
      item.addEventListener('click', () => {
        if (favoriteToolIds.includes(meta.id)) removeFavorite(meta.id);
        else addFavorite(meta.id);
      });
      grid.appendChild(item);
    }
    sec.appendChild(grid);
    body.appendChild(sec);
  }
  panel.querySelector<HTMLButtonElement>('#fav-picker-close')?.addEventListener('click', () => panel.remove());
  panel.addEventListener('mousedown', (e) => e.stopPropagation());
  document.body.appendChild(panel);

  // 定位：贴着快捷栏左侧、顶部对齐
  const bar = favoritesBarEl;
  if (bar) {
    const r = bar.getBoundingClientRect();
    const w = Math.min(420, window.innerWidth - 24);
    panel.style.width = `${w}px`;
    const left = Math.max(8, Math.min(r.left - w - 10, window.innerWidth - w - 8));
    const top = Math.max(56, Math.min(r.top, window.innerHeight - 420));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
  }
  // 点击外面关闭
  const outside = (ev: MouseEvent) => {
    if (!panel.isConnected) { document.removeEventListener('mousedown', outside, true); return; }
    const t = ev.target as Node | null;
    if (t && (panel.contains(t) || (favoritesBarEl && favoritesBarEl.contains(t)))) return;
    panel.remove();
    document.removeEventListener('mousedown', outside, true);
  };
  window.setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
  // 面板自身 Esc 关闭
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); panel.remove(); }
  });
  panel.tabIndex = -1;
  panel.focus();
}

function closeFavoritePicker(): void {
  document.getElementById('favorites-picker')?.remove();
}

function buildFavoritesBar(): void {
  const bar = $('favorites-bar');
  if (!bar) return;
  favoritesBarEl = bar;
  favoriteToolIds = loadFavoriteIds();
  favoritesBarVisible = loadFavoritesVisible();
  if (favoritesNeedFixing()) {
    // 一次性把旧版 9 个工具的收藏升级为新版默认列表（用户之后修改不再覆盖）。
    favoriteToolIds = [...DEFAULT_FAVORITE_TOOL_IDS];
    saveFavoriteIds();
    try { localStorage.setItem('trade-review-desk:favorites-bar-fix-1', '1'); } catch { /* ignore */ }
  }
  favoritesEditMode = false;
  favoritesDragId = null;
  renderFavoritesBar();
  // 面板打开时点快捷栏空白处不关闭
  bar.addEventListener('mousedown', (e) => e.stopPropagation());
}

function bindUi(): void {
  installChartContextMenu();
  bindSymbolsPopover();
  // 以后品种多了顶部标签可横向滚动：鼠标滚轮在标签栏上直接左右滚
  $('instrument-tabs').addEventListener('wheel', (event) => {
    const box = event.currentTarget as HTMLElement;
    if (box.scrollWidth <= box.clientWidth) return;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    event.preventDefault();
    box.scrollLeft += event.deltaY;
  }, { passive: false });
  buildDrawbar();
  initDrawer();
  setTradeJumpHandler((trade, replay) => {
    void jumpToTrade(trade, replay);
  });
  $('btn-magnet').addEventListener('click', () => setMagnet(!magnetEnabled));
  $('btn-undo').addEventListener('click', undoDrawing);
  $('btn-redo').addEventListener('click', redoDrawing);
  $('btn-clear').addEventListener('click', clearDrawings);
  $('btn-ema').addEventListener('click', toggleEma);
  $('btn-session').addEventListener('click', toggleSession);
  $('btn-replay').addEventListener('click', toggleReplay);
  $('btn-exit-replay').addEventListener('click', () => void exitReplayForCurrent({ clearSaved: true }));
  $('btn-import').addEventListener('click', openImportModal);
  $('btn-mt5').addEventListener('click', (event) => void updateAllData({ all: (event as MouseEvent).shiftKey }));
  $('btn-journal').addEventListener('click', () => void openJournal());
  $('btn-review-tool').addEventListener('click', () => void openReviewTool());
  $('btn-live').addEventListener('click', () => void openLiveDeskFlow());
  $('btn-theme').addEventListener('click', toggleTheme);
  $('btn-empty-mt5').addEventListener('click', (event) => void updateAllData({ all: (event as MouseEvent).shiftKey }));
  $('btn-empty-import').addEventListener('click', openImportModal);
  $('btn-empty-demo').addEventListener('click', () => void loadDemoData());

  // 库里回放条自带的「返回实时」X 也统一走我们的退出逻辑：退出前落盘画线 + 清掉该品种回放存档
  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest('.tcw-replay-realtime')) {
      event.preventDefault();
      event.stopPropagation();
      void exitReplayForCurrent({ clearSaved: true });
    }
  }, true);

  // 键盘：Esc 取消画线 / 回放；Alt+T/P/R；Ctrl+S 保存
  // （Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z 撤销重做在 installUndoRedoHotkeys 的捕获监听里统一处理，这里不再重复处理，
  //   否则会和 TradeCanvas 自己的快捷键一起一次按键撤两步）
  window.addEventListener('keydown', (event) => {
    // 实时看盘打开时由它自己处理键盘，主界面不响应，避免快捷键误触后面的复盘图表
    if (document.getElementById('live-overlay')) return;
    if (isJournalOpen()) {
      // 日志弹窗打开时，不让图表快捷键处理按键（弹窗自己处理 Esc）。
      return;
    }
    if (closeModalTarget) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeModal();
      }
      return;
    }
    // 画线进行中（包括文字/备注正在输入、只点了第一个锚点）按 Esc 优先退出画线，
    // 不让输入框把 Esc 吃掉，也不让快捷键误触其它操作。
    if (event.key === 'Escape' && chart?.getDrawingTool()) {
      event.preventDefault();
      exitDrawingTool();
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body && typeof active.blur === 'function') {
        try { active.blur(); } catch { /* ignore */ }
      }
      return;
    }
  const target = event.target as HTMLElement | null;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;

  // 选中画线后按 Delete：删掉选中的图形（可 Ctrl+Z 撤销）。输入框里的 Delete 走上面的文字删除，不受影响。
  // 图表库自己的弹窗/右键菜单打开时不抢这个键。
  const chartPopupOpen = Array.from(document.querySelectorAll<HTMLElement>('.tcw-modal, .tcw-context-menu, .tcw-select-menu, .tcw-drawing-settings'))
    .some((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
  if (isPlainDeleteKey(event) && !chartPopupOpen && deleteSelectedOnChart()) {
    event.preventDefault();
    return;
  }

  if (event.key === 'Escape') {
      if (chart?.getDrawingTool()) {
        exitDrawingTool();
      }
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    if (event.altKey && !mod) {
      const key = event.key.toLowerCase();
      const tool = TOOL_HOTKEYS[key];
      if (tool) {
        event.preventDefault();
        selectTool(tool);
        return;
      }
    }
  });

  // 拖拽 CSV 到页面导入
  setupDragDrop();

  // 关闭页面/切换前保存布局与回放进度（关掉软件再打开，回放还停在同一根 K 线）
  window.addEventListener('beforeunload', () => {
    persistReplaySession();
    persistActiveLayout();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      persistReplaySession();
      persistActiveLayout();
    }
  });

  // 兜底轮询：播放过程中定期保存回放进度；库的回放条被外部关掉时同步按钮状态
  window.setInterval(() => {
    if (!chart || !widgetReady || suppressSave) return;
    if (chart.isReplayActive()) {
      replayActive = true;
      persistReplaySession();
      updateReplayButton();
    } else if (replayActive && !replayTransition && !document.querySelector('.tcw-replay-bar')) {
      replayActive = false;
      updateReplayButton();
      updateHint();
    }
  }, 700);
}

function setupDragDrop(): void {
  const stage = $('chart-stage');
  const overlay = document.createElement('div');
  overlay.className = 'drop-overlay';
  overlay.innerHTML = '<div><strong>松开以导入 K 线 CSV</strong><span>导入到当前品种：<b id="drop-target"></b>（若已有数据，默认合并并保留旧历史与画线）</span></div>';
  stage.appendChild(overlay);
  let depth = 0;
  const isFileDrag = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  stage.addEventListener('dragenter', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    depth++;
    const t = overlay.querySelector('#drop-target');
    if (t) t.textContent = `${INSTRUMENT_MAP[activeSymbol].name} ${activeSymbol}`;
    overlay.classList.add('show');
  });
  stage.addEventListener('dragover', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  stage.addEventListener('dragleave', (event) => {
    if (!isFileDrag(event)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) overlay.classList.remove('show');
  });
  stage.addEventListener('drop', (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    depth = 0;
    overlay.classList.remove('show');
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    if (!/\.(csv|gz)$/i.test(file.name)) {
      toast('请拖入 .csv 或 .csv.gz 文件', 'warn');
      return;
    }
    const loading = showLoading(`正在导入 ${file.name}…`);
    void (async () => {
      try {
        const symbol = activeSymbol;
        const existing = datasets.get(symbol);
        const report = await importCsvInto(symbol, file, existing ? 'merge' : 'replace');
        toast(report.split('\n')[0]!, 'success', 3600);
      } catch (error) {
        toast(`导入失败：${error instanceof Error ? error.message : String(error)}`, 'error', 4600);
      } finally {
        loading.remove();
      }
    })();
  });
}

/* ───────────────────────── 启动 ───────────────────────── */

/**
 * 旧版 MT5 数据的 K 线时间是“服务器时间当 UTC”，与现在的真 UTC 差 2–3 小时。
 * 第一次启动时把这类数据集和它们保存的画线锚点一起回拨，之后不再重复处理。
 */
async function migrateLegacyMt5Time(): Promise<number> {
  const stored = await getAllDatasets();
  let migrated = 0;
  for (const ds of stored) {
    if (!ds || !Array.isArray(ds.bars) || !isInstrumentId(ds.symbol)) continue;
    const isLegacyMt5 = !ds.timeBase && !ds.isDemo && typeof ds.fileName === 'string' && ds.fileName.startsWith('MT5');
    if (!isLegacyMt5) continue;
    const bars = ds.bars.map((bar) => ({ ...bar, time: bar.time - mt5ServerOffsetMs(bar.time) }));
    await putDataset({ ...ds, bars, timeBase: 'utc' });
    const saved = loadSavedLayout(ds.symbol);
    if (saved) saveLayout(ds.symbol, withoutSessionShading(shiftLayoutTimes(saved, (ms) => ms - mt5ServerOffsetMs(ms))));
    migrated++;
  }
  return migrated;
}

type DeskView = 'live' | 'review';

function setDeskView(view: DeskView): void {
  document.documentElement.dataset.view = view;
}

function requestedDeskView(): DeskView {
  try { return new URLSearchParams(window.location.search).get('view') === 'review' ? 'review' : 'live'; } catch { return 'live'; }
}

let reviewBootPromise: Promise<void> | null = null;
let liveOpening = false;

/** 初始化历史复盘界面。只在真正切换到复盘时执行，实盘首屏不再等待它。 */
async function bootReviewSurface(): Promise<void> {
  bindUi();
  installUndoRedoHotkeys();
  renderInstrumentTabs();
  renderTimeframes();
  renderToolButtons();
  updateEmaButton();
  updateSessionButton();
  updateHint();

  try {
    const migrated = await migrateLegacyMt5Time();
    if (migrated > 0) {
      toast(`已把 ${migrated} 个品种的旧 MT5 行情与画线统一到真 UTC（界面按北京时间显示）`, 'info', 5600);
    }
    const stored = await getAllDatasets();
    for (const ds of stored) {
      if (ds && Array.isArray(ds.bars) && ds.bars.length >= 2 && isInstrumentId(ds.symbol)) {
        let dataset = ds;
        // US500 旧数据（全时段）在启动时一次性裁成只保留美盘
        if (dataset.symbol === 'US500') {
          const filtered = filterUsSessionBars(dataset.bars);
          if (filtered.length !== dataset.bars.length && filtered.length >= 2) {
            dataset = { ...dataset, bars: filtered };
            try { await putDataset(dataset); } catch { /* ignore */ }
          }
        }
        if (dataset.bars.length >= 2) datasets.set(dataset.symbol, dataset);
      }
    }
  } catch (error) {
    toast(`读取本地数据库失败：${error instanceof Error ? error.message : String(error)}`, 'error', 5000);
  }

  // 上次选中的品种被隐藏了的话，切到第一个可见品种（优先有数据的）
  if (hiddenSymbols.has(activeSymbol)) {
    activeSymbol = fallbackVisibleSymbol(true);
    try { localStorage.setItem(APP_STORAGE.activeSymbol, activeSymbol); } catch { /* ignore */ }
  }
  createWidget();
}

function ensureReviewReady(): Promise<void> {
  if (!reviewBootPromise) {
    reviewBootPromise = bootReviewSurface().catch((error) => {
      reviewBootPromise = null;
      throw error;
    });
  }
  return reviewBootPromise;
}

/** 从实盘的「复盘」切换按钮进入历史复盘；复盘首帧就绪前实盘覆盖层保持显示。 */
async function showReviewView(): Promise<void> {
  setDeskView('review');
  try {
    await ensureReviewReady();
    window.dispatchEvent(new Event('resize'));
  } catch (error) {
    setDeskView('live');
    toast(`复盘界面加载失败：${error instanceof Error ? error.message : String(error)}`, 'error', 5000);
    throw error;
  }
}

interface LivePrepareResult {
  ok?: boolean;
  mt5?: { ready?: boolean; started?: boolean };
  steps?: string[];
}

/** 行情源准备在后台并行做：先让实盘界面立即出现，收到结果后再提示。 */
function prepareLiveEnvironmentInBackground(): Promise<LivePrepareResult | null> {
  return fetch('/api/live/prepare', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }).then(async (response) => {
    const data = await response.json().catch(() => null);
    return data && typeof data === 'object' ? data as LivePrepareResult : null;
  }).catch(() => null).then((prepared) => {
    if (prepared) {
      const steps = Array.isArray(prepared.steps) ? prepared.steps.filter(Boolean) : [];
      if (prepared.ok === false) {
        toast(steps.length > 0 ? steps.join('；') : 'MT5 未能自动准备，请手动检查', 'warn', 6500);
      } else if (prepared.mt5?.started) {
        toast(steps.length > 0 ? steps.join('；') : 'MT5 已就绪', 'success', 4800);
      }
    }
    return prepared;
  });
}

/** 打开实时看盘（首屏直接启动 / 复盘顶栏「实时看盘」按钮共用）。 */
async function openLiveDeskFlow(): Promise<void> {
  if (document.getElementById('live-overlay') || liveOpening) return;
  liveOpening = true;
  const btn = document.getElementById('btn-live') as HTMLButtonElement | null;
  if (btn?.dataset.busy === '1') { liveOpening = false; return; }
  const label = btn?.querySelector('span');
  const originalLabel = label?.textContent || '实时看盘';
  if (btn) btn.dataset.busy = '1';
  btn?.classList.add('is-preparing');
  if (label) label.textContent = '准备中…';
  try {
    // 行情源准备与前端模块加载并行；实盘界面会先挂载显示，不等待一键准备完成。
    const preparePromise = prepareLiveEnvironmentInBackground();
    const mod = await import('./live/live-panel');
    await mod.openLiveDesk({
      theme: appTheme,
      prepare: preparePromise,
      onMounted: () => setDeskView('live'),
      onSwitchToReview: showReviewView,
    });
  } catch (error) {
    toast(`实时看盘加载失败：${error instanceof Error ? error.message : String(error)}`, 'error', 5000);
    if (!document.getElementById('live-overlay')) {
      // 极端情况下实盘模块加载失败：回退到仍可用的历史复盘，避免窗口停在空白首屏。
      try { await showReviewView(); } catch { /* 已提示 */ }
    }
  } finally {
    liveOpening = false;
    if (btn) btn.dataset.busy = '0';
    btn?.classList.remove('is-preparing');
    if (label) label.textContent = originalLabel;
  }
}

async function boot(): Promise<void> {
  applyTheme(appTheme, false);
  const entry = requestedDeskView();
  setDeskView(entry);
  updateHint();
  if (entry === 'review') await showReviewView();
  else await openLiveDeskFlow();
}

// 将调试入口挂在 window（仅同源本地使用，便于排障）
declare global {
  interface Window {
    __reviewDesk?: {
      get chart(): Chart | null;
      get widget(): ChartWidget | null;
      datasets: Map<InstrumentId, StoredDataset>;
      getState(): { symbol: InstrumentId; timeframe: TimeframeId; emaVisible: boolean; replayActive: boolean; hidden: string[]; theme: UiTheme; monochrome: boolean };
      reloadActiveChart(): Promise<void>;
    };
  }
}
window.__reviewDesk = {
  get chart() { return chart; },
  get widget() { return widget; },
  datasets,
  getState: () => ({ symbol: activeSymbol, timeframe: activeTimeframe, emaVisible, fourBarCountVisible, replayActive, hidden: [...hiddenSymbols], theme: appTheme, monochrome: monochromeEnabled }),
  reloadActiveChart: () => reloadActiveChart(),
};

void boot().catch((error) => {
  toast(`界面启动失败：${error instanceof Error ? error.message : String(error)}`, 'error', 6000);
});
