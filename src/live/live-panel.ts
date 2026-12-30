/**
 * 实时看盘（主界面，首次打开即加载）
 * - 由入口动态 import 并先挂载界面；行情源准备与目录加载在后台继续，不挡首屏。
 * - 历史复盘只在用户点击「复盘」切换按钮后初始化；普通 Esc 不退出、不切界面。
 * - 只读 MT5 / 币安公开行情，不读写复盘数据库、不触碰主界面数据集与回放状态。
 * - 只给当前图表订阅实时 K 线；自选列表批量报价节流轮询；切回复盘时销毁图表并让后端回收 worker。
 */
import {
  ChartWidget,
  type ChartWidgetOptions,
  type ChartMenuItemsContext,
  type WidgetMenuItem,
} from '@tradecanvas/chart/widget';
import type {
  BarsRequest,
  BarsSubscription,
  Chart,
  ConnectionState,
  DataFeed,
  DrawingState,
  FeedSubscriber,
  OHLCBar,
  SymbolInfo,
  TimeFrame,
  TradingOrder,
  TradingPosition,
} from '@tradecanvas/chart';
import {
  ALL_TOOLS,
  DEFAULT_FAVORITE_TOOL_IDS,
  DRAWING_TOOL_IDS,
  FAVORITES_STORAGE_KEY,
  TOOL_HOTKEYS,
  TOOL_MAP,
  resolveToolType,
  toolIdForChartType,
  type ToolId,
} from '../tools';
import { DrawingDefaultsKeeper } from '../drawing-defaults';
import { DrawingHistory } from '../drawing-history';
import { deleteSelectedDrawings, isPlainDeleteKey } from '../delete-selected-drawings';
import { applyPureWhiteChartStyle } from '../pure-white-chart';
import { migrateRiskRewardDrawings, registerRiskRewardRLabels } from '../risk-reward-labels';
import { isUsSessionTime } from '../us-session';
import {
  LIVE_CATEGORIES,
  classifyLiveSymbol,
  isLiveSymbolAllowed,
  liveCategoryLabel,
} from './live-categories';
import { symbolBadgeFor } from './symbol-logos';
import { registerMonochromeCandleOutline } from './monochrome-candle-outline';
import {
  registerFourBarNumberOverlay,
} from './four-bar-number-indicator';
import './live.css';

type LiveTf = '1m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d';
type LiveSource = 'mt5' | 'binance';
type SideTab = 'pinned' | 'all';

interface LiveSymbol {
  id: string;
  source: LiveSource;
  symbol: string;
  display: string;
  group: 'fx' | 'commodity' | 'index' | 'mt5crypto' | 'tradfi' | 'crypto';
  digits: number;
  description?: string;
  price?: number | null;
  changePct?: number | null;
  /** 币安：24 小时成交额（USDT 计价，跨品种可比，用于排序与显示） */
  quoteVolume?: number | null;
  /** 币安：24 小时基础资产成交量（如 BTC 个数） */
  volume?: number | null;
  /** 成交额快照时间（毫秒） */
  volumeAt?: number | null;
}

interface LiveQuote {
  id: string;
  symbol: string;
  price: number | null;
  changePct?: number | null;
  bid?: number | null;
  ask?: number | null;
  ts?: number | null;
  quoteVolume?: number | null;
  volume?: number | null;
  volumeAt?: number | null;
}

interface LiveCatalogResponse {
  ok: boolean;
  symbols: LiveSymbol[];
  errors?: Record<string, string>;
}

interface ChartAxisInternals {
  priceAxisWidth: number;
  layoutManager: { setPriceAxisWidth(width: number): void };
  viewport: { setPriceAxisWidth(width: number): void; setChartRect(rect: unknown): void };
  panes: { invalidate(): void; resolved(): { mainChartRect: unknown } };
  fitPriceAxisWidth(): boolean;
  updateViewportAndRender?: (force?: boolean) => void;
}

/* ───────── 币安实盘只读层（第一步：只画持仓线 / 挂单线，不下单） ───────── */

interface PrivateAccountSummary {
  totalWalletBalance: number;
  totalUnrealizedProfit: number;
  totalMarginBalance: number;
  totalInitialMargin: number;
  totalMaintMargin: number;
  availableBalance: number;
}

interface PrivateSnapshot {
  ok: boolean;
  symbol: string;
  positions: TradingPosition[];
  orders: TradingOrder[];
  skippedCount: number;
  account: PrivateAccountSummary | null;
  warnings: string[];
  updatedAt: number;
}

interface PrivateStatusResponse {
  ok: boolean;
  configured: boolean;
  apiKey: string;
  readOnly?: boolean;
}

/* ───────── 价格警报（后端常驻引擎 + 桌面通知 + 微信推送） ───────── */

type AlertDirection = 'above' | 'below';
type AlertRuleState = 'pending' | 'armed' | 'triggered' | 'already' | 'stale' | 'error' | 'disabled';

interface AlertRule {
  id: string;
  symbolId: string;
  source: LiveSource;
  symbol: string;
  display: string;
  digits: number;
  direction: AlertDirection;
  price: number;
  note: string;
  once: boolean;
  desktop: boolean;
  push: boolean;
  enabled: boolean;
  triggerCount: number;
  triggeredAt: number | null;
  createdAt: number;
  updatedAt: number;
  state: AlertRuleState;
  lastPrice: number | null;
  lastQuoteAt: number | null;
  lastError: string;
  armed: boolean;
}

interface AlertChannelResult {
  status: 'pending' | 'sent' | 'error' | 'skipped' | 'off';
  error?: string;
  skipped?: boolean;
}

interface AlertEvent {
  id: string;
  ruleId: string;
  symbolId: string;
  symbol: string;
  display: string;
  direction: AlertDirection;
  target: number;
  price: number;
  digits: number;
  note: string;
  ts: number;
  triggeredAt: number;
  message: string;
  desktop: boolean;
  push: boolean;
  channels: { desktop: AlertChannelResult; wechat: AlertChannelResult };
}

interface AlertStatusResponse {
  ok: boolean;
  rules: AlertRule[];
  events: AlertEvent[];
  engine: {
    pollMs: number;
    lastPollAt: number | null;
    lastSuccessAt: number | null;
    lastError: string;
    storageError: string;
    activeSources: LiveSource[];
  };
  channels: {
    desktop: { available: boolean };
    wechat: { configured: boolean; provider: string; providerLabel: string; masked: string };
  };
  serverNow: number;
}

interface PrivatePositionMeta {
  leverage?: number;
  marginType?: string;
  liquidationPrice?: number;
  initialMargin?: number;
  unrealizedPnl?: number;
  roe?: number | null;
  notional?: number;
  exchangeSymbol?: string;
}

interface PrivateLabelCtx {
  side: 'buy' | 'sell';
  quantity: number;
  entryPrice: number;
  pnl: number;
  pnlPct: number;
}

type PrivateState = 'off' | 'idle' | 'connecting' | 'live' | 'stale' | 'error';

const TF_LIST: readonly { id: LiveTf; label: string; title: string }[] = [
  { id: '1m', label: '1m', title: '1 分钟' },
  { id: '5m', label: '5m', title: '5 分钟' },
  { id: '15m', label: '15m', title: '15 分钟' },
  { id: '30m', label: '30m', title: '30 分钟' },
  { id: '1h', label: '1H', title: '1 小时' },
  { id: '4h', label: '4H', title: '4 小时' },
  { id: '1d', label: '1D', title: '1 天' },
];
const TF_VALUES = new Set<string>(TF_LIST.map((item) => item.id));

const STORAGE = {
  pinned: 'trade-review-desk:live:pinned-v1',
  pinGroups: 'trade-review-desk:live:pin-groups-v1',
  pinGroupOrder: 'trade-review-desk:live:ui:pin-group-order-v1',
  pinHidden: 'trade-review-desk:live:ui:pin-hidden-groups-v1',
  active: 'trade-review-desk:live:active-v1',
  timeframe: 'trade-review-desk:live:timeframe-v1',
  drawingsPrefix: 'trade-review-desk:live:drawings-v1:',
  sideHidden: 'trade-review-desk:live:ui:side-hidden-v1',
  sideRight: 'trade-review-desk:live:ui:side-right-v1',
  sideWidth: 'trade-review-desk:live:ui:side-width-v1',
  priceColWidth: 'trade-review-desk:live:ui:price-col-width-v1',
  chartAxisWidth: 'trade-review-desk:live:ui:chart-axis-width-v1',
  toolsHidden: 'trade-review-desk:live:ui:tools-hidden-v1',
  quickbarVisible: 'trade-review-desk:live:ui:quickbar-visible-v1',
  quickbarPos: 'trade-review-desk:live:ui:quickbar-pos-v1',
  privateOverlay: 'trade-review-desk:live:private-overlay-v1',
  collapsedGroups: 'trade-review-desk:live:ui:collapsed-groups-v1',
  monochrome: 'trade-review-desk:live:ui:monochrome-v1',
  fourBarCount: 'trade-review-desk:live:ui:four-bar-count-v1',
  volumeVisible: 'trade-review-desk:live:ui:volume-visible-v1',
};

/** 自选的两个分组：当前关注的波段交易区 / 待观察区。顺序可上下拖动，默认按此顺序。 */
type PinGroupKey = 'focus' | 'watch';
const PIN_GROUP_DEFS: readonly { key: PinGroupKey; label: string; hint: string }[] = [
  { key: 'focus', label: '当前关注 · 波段交易区', hint: '正在跟踪、准备出手的波段交易品种；按住品种左侧 ⋮⋮ 可拖动排序，也可拖到其它分组；按住分组标题左侧 ⋮⋮ 可上下拖动分组' },
  { key: 'watch', label: '待观察区', hint: '先放着观察、等信号的品种；按住品种左侧 ⋮⋮ 可拖动排序，也可拖到当前关注区；按住分组标题左侧 ⋮⋮ 可上下拖动分组' },
];
const PIN_GROUP_ORDER_DEFAULT: PinGroupKey[] = ['focus', 'watch'];

const SIDE_MIN_WIDTH = 220;
const SIDE_MAX_WIDTH = 520;
const SIDE_MAIN_MIN_WIDTH = 560;
const SIDE_KEY_STEP = 16;
const PRICE_COL_MIN_WIDTH = 56;
const PRICE_COL_MAX_WIDTH = 180;
const PRICE_COL_KEY_STEP = 16;
const PRICE_COL_RESERVED_WIDTH = 130;
const CHART_AXIS_MIN_WIDTH = 58;
const CHART_AXIS_MAX_WIDTH = 180;
const CHART_AXIS_KEY_STEP = 16;
const QUICKBAR_MARGIN = 8;
const QUICKBAR_KEY_STEP = 12;

const DEFAULT_PINNED = [
  'mt5:XAUUSD', 'mt5:EURUSD', 'mt5:GBPUSD', 'mt5:USDJPY', 'mt5:AUDUSD', 'mt5:USDCAD',
  'mt5:USDCHF', 'mt5:NZDUSD', 'mt5:XAGUSD', 'mt5:XTIUSD', 'mt5:US500',
  'binance:XAUUSDT',
  'binance:BTCUSDT', 'binance:ETHUSDT', 'binance:SOLUSDT', 'binance:BNBUSDT',
  'binance:XRPUSDT', 'binance:DOGEUSDT',
];

const FRIENDLY_NAMES: Record<string, string> = {
  XAUUSD: '黄金 / 美元', XAGUSD: '白银 / 美元', XPTUSD: '铂金 / 美元', XPDUSD: '钯金 / 美元',
  USOIL: 'WTI 原油', XTIUSD: 'WTI 原油', UKOIL: '布伦特原油', XBRUSD: '布伦特原油', NGAS: '天然气',
  US500: '标普 500', US30: '道琼斯 30', USTEC: '纳斯达克 100', US100: '纳斯达克 100',
  NAS100: '纳斯达克 100', GER40: '德国 DAX 40', UK100: '英国富时 100', JP225: '日经 225', HK50: '恒生指数',
  BTCUSD: '比特币 / 美元', ETHUSD: '以太坊 / 美元', XRPUSD: '瑞波币 / 美元', SOLUSD: 'Solana / 美元',
  BTC: '比特币', ETH: '以太坊', SOL: 'Solana', BNB: '币安币', XRP: '瑞波币', DOGE: '狗狗币',
  ADA: '艾达币', AVAX: 'Avalanche', LINK: 'Chainlink', LTC: '莱特币', DOT: 'Polkadot',
  TRX: '波场', SUI: 'Sui', LTCUSD: '莱特币 / 美元', BCHUSD: '比特现金 / 美元',
  XAU: '黄金', XAG: '白银', XPT: '铂金', XPD: '钯金', XAUT: '黄金代币', PAXG: '黄金代币',
  CL: 'WTI 原油', BZ: '布伦特原油', COPPER: '铜',
};

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch] as string));
}

function readStorage(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeStorage(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

async function apiGet<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: 'no-store' });
  let payload: unknown = null;
  try { payload = await response.json(); } catch { /* ignore */ }
  const data = payload as { ok?: boolean; error?: string } | null;
  if (!response.ok || !data || data.ok === false) {
    throw new Error(data?.error || `行情接口返回 HTTP ${response.status}`);
  }
  return data as T;
}

async function apiPost<T>(url: string, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  let payload: unknown = null;
  try { payload = await response.json(); } catch { /* ignore */ }
  const data = payload as { ok?: boolean; error?: string } | null;
  if (!response.ok || !data || data.ok === false) {
    throw new Error(data?.error || `接口返回 HTTP ${response.status}`);
  }
  return data as T;
}

function normalizeBar(raw: OHLCBar): OHLCBar {
  return {
    time: Number(raw.time),
    open: Number(raw.open),
    high: Number(raw.high),
    low: Number(raw.low),
    close: Number(raw.close),
    volume: Number(raw.volume ?? 0),
  };
}

/** 实时看盘里只保留美盘时段的品种：MT5 US500（口径与复盘台历史数据一致：纽约 09:30–16:00，自动跟随夏令时） */
function isUsSessionOnly(id: string, meta?: LiveSymbol): boolean {
  if (id === 'mt5:US500') return true;
  return !!meta && meta.source === 'mt5' && meta.symbol === 'US500';
}

/* ───────────────────────── 数据源：只给图表当前订阅送实时 K 线 ───────────────────────── */

class LiveFeed implements DataFeed {
  readonly name = 'live-readonly';
  readonly pagesBack = false;
  readonly supportedTimeframes: readonly TimeFrame[] = TF_LIST.map((item) => item.id as TimeFrame);
  private readonly symbols = new Map<string, LiveSymbol>();
  onData?: (id: string, error?: string) => void;
  onConnection?: (id: string, state: ConnectionState, error?: string) => void;
  onTick?: (id: string, price: number, barTime: number) => void;

  setSymbols(list: LiveSymbol[]): void {
    this.symbols.clear();
    for (const item of list) this.symbols.set(item.id, item);
  }

  getSymbol(id: string): LiveSymbol | undefined {
    return this.symbols.get(id);
  }

  async getBars(request: BarsRequest): Promise<OHLCBar[]> {
    const meta = this.symbols.get(request.symbol);
    if (!meta) return [];
    const tf = String(request.timeframe);
    // MT5 冷门品种首次取太多历史会让终端同步下载十几到几十秒；实时看盘只保留最近 600 根，
    // 足够覆盖各周期 EMA20（4H 约 100 天、1D 约 2 年多），切换更快，也不占内存。
    // US500 例外：只保留美盘 K 线，先多取一些原始 K 线再筛，避免非美盘时段筛完一根不剩。
    const usOnly = isUsSessionOnly(request.symbol, meta);
    const maxBars = usOnly ? 8000 : (meta.source === 'mt5' ? 600 : 1500);
    const wanted = Math.max(2, Math.floor(request.countBack || maxBars));
    const limit = usOnly ? maxBars : Math.max(2, Math.min(maxBars, wanted));
    const url = `/api/live/bars?source=${meta.source}&symbol=${encodeURIComponent(meta.symbol)}&tf=${encodeURIComponent(tf)}&limit=${limit}`;
    try {
      const data = await apiGet<{ bars: OHLCBar[] }>(url);
      let bars = (data.bars || []).map(normalizeBar).filter((bar) => Number.isFinite(bar.time) && bar.close > 0);
      if (usOnly) bars = bars.filter((bar) => isUsSessionTime(bar.time)).slice(-Math.min(1500, wanted));
      this.onData?.(request.symbol);
      return bars;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.onData?.(request.symbol, message);
      throw error;
    }
  }

  subscribeBars(request: BarsSubscription, subscriber: FeedSubscriber): () => void {
    const meta = this.symbols.get(request.symbol);
    if (!meta) return () => undefined;
    const tf = String(request.timeframe);
    const id = request.symbol;
    const interval = meta.source === 'mt5' ? 500 : 1000;
    let stopped = false;
    let timer: number | undefined;
    let failures = 0;
    let firstFailureAt = 0;
    let lastState: ConnectionState | '' = '';
    const setState = (state: ConnectionState, error?: string) => {
      if (lastState === state && !error) return;
      lastState = state;
      try { subscriber.connection(state); } catch { /* ignore */ }
      this.onConnection?.(id, state, error);
    };
    const poll = async (): Promise<void> => {
      if (stopped) return;
      let nextDelay = interval;
      // 窗口最小化/被遮挡/切到后台也照常轮询：行情不断、worker 不会被闲置回收，切回来不用重新加载
      try {
        const url = `/api/live/last?source=${meta.source}&symbol=${encodeURIComponent(meta.symbol)}&tf=${encodeURIComponent(tf)}`;
        const data = await apiGet<{ bars: OHLCBar[] }>(url);
        if (stopped) return;
        // 防呆：K 线开始时间不可能在未来（允许 5 分钟时钟误差）。若后端时区偏移异常把最新 K 线
        // 推后一小时，这里直接丢弃，避免历史 K 线旁边凭空多出两根重复的“未来 K 线”和错误倒计时。
        const nowMs = Date.now();
        const allBars = (data.bars || []).map(normalizeBar).filter((bar) => Number.isFinite(bar.time) && bar.close > 0 && bar.time <= nowMs + 5 * 60_000);
        // US500 只把美盘时段（纽约 09:30–16:00）的 K 线送给图表；非美盘时段不新增 K 线
        const bars = isUsSessionOnly(id, meta) ? allBars.filter((bar) => isUsSessionTime(bar.time)) : allBars;
        bars.forEach((bar, index) => {
          if (!stopped) subscriber.bar(bar, index < bars.length - 1);
        });
        // 顶栏现价仍用最新原始报价，非美盘时段（期货电子盘）也能看到报价变化
        const latest = allBars[allBars.length - 1];
        if (latest && latest.close > 0) this.onTick?.(id, latest.close, latest.time);
        failures = 0;
        firstFailureAt = 0;
        setState('connected');
      } catch (error) {
        failures += 1;
        const now = Date.now();
        if (failures === 1) firstFailureAt = now;
        const message = error instanceof Error ? error.message : String(error);
        if (meta.source === 'mt5') {
          // MT5（本机终端 / 券商掉线）失败时指数退避：0.5s → 1s → 2s → 3s 封顶。
          // 终端与券商断开时不再每 0.5 秒持续敲终端，同时仍在下一次轮询自动恢复。
          if (failures >= 2) nextDelay = Math.min(3000, interval * (2 ** Math.min(3, failures - 1)));
          // 短暂抖动（前 6 秒内，或失败次数很少）只显示"重连中…"；持续失败才显示"连接中断"。
          if (failures >= 3 && now - firstFailureAt >= 6000) setState('disconnected', message);
          else if (failures === 1) setState('reconnecting', message);
        } else {
          // 币安继续保持原节奏：连续 4 次失败才显示"连接中断"。
          if (failures >= 4) setState('disconnected', message);
          else if (failures === 1) setState('reconnecting', message);
        }
      } finally {
        if (!stopped) timer = window.setTimeout(() => void poll(), nextDelay);
      }
    };
    timer = window.setTimeout(() => void poll(), 80);
    return () => {
      stopped = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }

  async resolveSymbol(symbol: string): Promise<SymbolInfo | null> {
    const meta = this.symbols.get(symbol);
    if (!meta) return null;
    return {
      symbol: meta.id,
      description: meta.display,
      exchange: meta.source === 'mt5' ? 'MT5' : 'Binance',
      type: meta.group === 'fx' ? 'forex' : meta.group === 'crypto' || meta.group === 'mt5crypto' ? 'crypto' : meta.group === 'index' ? 'index' : 'commodity',
      pricePrecision: Math.max(0, Math.min(8, meta.digits || 2)),
      timeZone: 'Asia/Shanghai',
      currency: 'USD',
    };
  }
}

/* ───────────────────────── 面板 ───────────────────────── */

export interface OpenLiveDeskOptions {
  theme?: 'dark' | 'light';
  /** 后端一键就绪（只检查 / 启动 MT5）；界面先挂载，收到结果后再加载行情目录。 */
  prepare?: Promise<unknown>;
  /** 根节点已经挂到页面上（用于此时隐藏后面的复盘界面）。 */
  onMounted?: () => void;
  /** 点击明确的「复盘」切换按钮时回调；返回的 Promise 完成后再关闭实盘覆盖层。 */
  onSwitchToReview?: () => void | Promise<void>;
}

declare global {
  interface Window {
    __liveDesk?: {
      get chart(): Chart | null;
      get widget(): ChartWidget | null;
      getState(): {
        activeId: string; timeframe: string; pinned: string[];
        pinnedGroups: Record<PinGroupKey, string[]>; pinGroupOrder: PinGroupKey[]; hiddenPinGroups: PinGroupKey[];
        chartDrawingsOwner: string;
        quotes: number; drawings: number;
      };
      /** 给讲盘陪审团/测试读取当前品种、周期、visible bars、画线与干净图表快照（不落盘）。 */
      getReviewContext(captureImage?: boolean): Record<string, unknown> | null;
      get privateSnapshot(): PrivateSnapshot | null;
      get privateState(): string;
      get privateError(): string;
    };
  }
}

export async function openLiveDesk(options: OpenLiveDeskOptions = {}): Promise<void> {
  if (document.getElementById('live-overlay')) return;
  const panel = new LiveDesk(options.theme === 'light' ? 'light' : 'dark', options.onSwitchToReview);
  await panel.mount(options.prepare, options.onMounted);
}

class LiveDesk {
  private readonly root: HTMLDivElement;
  private readonly feed = new LiveFeed();
  private readonly symbols = new Map<string, LiveSymbol>();
  private readonly quotes = new Map<string, LiveQuote>();
  private pinned: string[] = [];
  private activeId = '';
  private activeTf: LiveTf = '15m';
  private activeTab: SideTab = 'pinned';
  private searchQuery = '';
  private theme: 'dark' | 'light';
  private chart: Chart | null = null;
  private widget: ChartWidget | null = null;
  private emaId: string | null = null;
  private drawingDefaults: DrawingDefaultsKeeper | null = null;
  /** 画线撤销 / 重做历史（只记画线；实时看盘面板是 aria-modal 对话框，库自带的 Ctrl+Z 不会触发，由这里接管） */
  private drawingHistory: DrawingHistory | null = null;
  private readonly onSwitchToReview?: () => void | Promise<void>;
  private switchingToReview = false;
  private emaVisible = true;
  private currentTool: ToolId = 'select';
  private closed = false;
  private catalogLoaded = false;
  private suppressSave = false;
  /** 当前图表里实际装载的是哪个品种的画线（切换品种加载期间为空：这段时间的事件不能写盘，否则旧品种的画线会被存到新品种名下） */
  private chartOwnerId = '';
  private chartOwnerTf: LiveTf | '' = '';
  private chartGeneration = 0;
  private saveTimer: number | undefined;
  private quoteTimer: number | undefined;
  private quoteInFlight = false;
  private volumeRefreshInFlight = false;
  private volumeRefreshTimer: number | undefined;
  /** 供「讲盘陪审团」直连读取的当前图表上下文发布（仅本机 127.0.0.1 内存，不落盘）。 */
  private reviewContextTimer: number | undefined;
  private reviewContextDebounce: number | undefined;
  private reviewContextInFlight = false;
  private reviewContextDirty = false;
  private reviewContextAbort: AbortController | null = null;
  private readonly reviewContextOwnerId = `live-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  private quoteFailures: Record<string, number> = { mt5: 0, binance: 0 };
  private lastQuoteAt = 0;
  private feedState: ConnectionState | '' = '';
  private feedError = '';
  private sourceErrors: Record<string, string> = {};
  private catalogErrors: Record<string, string> = {};
  private catalogRetryTimer: number | undefined;
  private catalogRefreshing = false;
  private pinGroups: Record<PinGroupKey, string[]> = { focus: [], watch: [] };
  private pinGroupOrder: PinGroupKey[] = [...PIN_GROUP_ORDER_DEFAULT];
  private hiddenPinGroups = new Set<PinGroupKey>();
  private dragState: {
    id: string; pointerId: number; startX: number; startY: number; startLeft: number; startTop: number;
    ghost: HTMLElement; sourceRow: HTMLElement;
    target: { group: PinGroupKey; index: number } | null;
    indicatorRow: HTMLElement | null; indicatorGroup: HTMLElement | null;
  } | null = null;
  private groupDragState: {
    key: PinGroupKey; pointerId: number; startX: number; startY: number; startLeft: number; startTop: number;
    ghost: HTMLElement; sourceHead: HTMLElement;
    target: PinGroupKey | null; indicatorHead: HTMLElement | null;
  } | null = null;
  private cleanup: Array<() => void> = [];
  private searchDebounce: number | undefined;
  private sideHidden = false;
  private sideRight = true;
  private sideWidth: number | null = null;
  private resizePointerId: number | null = null;
  private resizeStartX = 0;
  private resizeStartWidth = 0;
  private priceColWidth: number | null = null;
  private priceColPointerId: number | null = null;
  private priceColStartX = 0;
  private priceColStartWidth = 0;
  private chartAxisWidth: number | null = null;
  private axisPointerId: number | null = null;
  private axisStartX = 0;
  private axisStartWidth = 0;
  private toolsHidden = false;
  private quickbarVisible = true;
  private quickbarPos: { x: number; y: number } | null = null;
  private quickbarCurrent: { x: number; y: number } | null = null;
  private quickbarPointerId: number | null = null;
  private quickbarStartX = 0;
  private quickbarStartY = 0;
  private quickbarStartLeft = 0;
  private quickbarStartTop = 0;
  private quickbarMoved = false;
  private quickPickerOpen = false;
  private favorites: ToolId[] = [];
  private privateConfigured = false;
  private privateKeyMasked = '';
  private privateOverlayOn = true;
  private privatePanelOpen = false;
  private privateState: PrivateState = 'off';
  private privateError = '';
  private privateSnap: PrivateSnapshot | null = null;
  private privateTimer: number | undefined;
  private privateInFlight = false;
  private privateSaving = false;
  /** 「全部品种」里被用户收起的分类键（见 live-categories.ts），持久化在 localStorage。 */
  private collapsedGroups = new Set<string>();
  /** K 线黑白款（阴阳线同色描边/空心，配色走灰阶），持久化在 localStorage */
  private monochrome = false;
  /** 每4根计数覆盖层开关（右键菜单可切换，默认打开） */
  private fourBarCountVisible = true;
  /** 下方成交量副图是否显示（右键菜单或顶栏按钮切换），持久化在 localStorage */
  private volumeVisible = true;
  /* 价格警报：状态来自后端 /api/alerts/status，规则与触发记录由后端持久化 */
  private alertPanelOpen = false;
  private alertRules: AlertRule[] = [];
  private alertEvents: AlertEvent[] = [];
  private alertEngine: AlertStatusResponse['engine'] | null = null;
  private alertChannels: AlertStatusResponse['channels'] | null = null;
  private alertTimer: number | undefined;
  private alertToastTimer: number | undefined;
  private alertNoticeTimer: number | undefined;
  private alertInFlight = false;
  private alertRefreshSeq = 0;
  private alertLoaded = false;
  private alertLastEventId = '';
  private alertEditingId: string | null = null;
  private alertFormBusy = false;
  private alertToastSymbolId = '';
  private alertPushProviderTouched = false;

  constructor(theme: 'dark' | 'light', onSwitchToReview?: () => void | Promise<void>) {
    this.theme = theme;
    this.onSwitchToReview = onSwitchToReview;
    this.root = document.createElement('div');
    this.root.id = 'live-overlay';
    this.root.className = 'live-overlay';
    this.root.dataset.theme = theme;
    this.root.setAttribute('role', 'dialog');
    this.root.setAttribute('aria-modal', 'true');
    this.root.setAttribute('aria-label', '实时看盘');
  }

  private $(id: string): HTMLElement {
    const el = this.root.querySelector<HTMLElement>(`#${id}`);
    if (!el) throw new Error(`实时看盘界面缺少 #${id}`);
    return el;
  }

  private on<K extends keyof WindowEventMap>(target: Window, type: K, listener: (event: WindowEventMap[K]) => void, opts?: boolean | AddEventListenerOptions): void {
    target.addEventListener(type, listener, opts);
    this.cleanup.push(() => target.removeEventListener(type, listener, opts));
  }

  async mount(prepare?: Promise<unknown>, onMounted?: () => void): Promise<void> {
    this.sideHidden = readStorage(STORAGE.sideHidden) === '1';
    // 实时看盘默认把品种列表放在右侧（TradingView 式）；可在品种栏右上角按钮切回左侧
    this.sideRight = readStorage(STORAGE.sideRight) !== '0';
    const storedSideWidth = Number(readStorage(STORAGE.sideWidth));
    this.sideWidth = Number.isFinite(storedSideWidth) && storedSideWidth > 0 ? storedSideWidth : null;
    const storedPriceCol = Number(readStorage(STORAGE.priceColWidth));
    this.priceColWidth = Number.isFinite(storedPriceCol) && storedPriceCol > 0 ? storedPriceCol : null;
    const storedAxisWidth = Number(readStorage(STORAGE.chartAxisWidth));
    this.chartAxisWidth = Number.isFinite(storedAxisWidth) && storedAxisWidth > 0 ? storedAxisWidth : null;
    try {
      const pos = JSON.parse(readStorage(STORAGE.quickbarPos) || 'null') as { x?: unknown; y?: unknown } | null;
      if (pos && Number.isFinite(Number(pos.x)) && Number.isFinite(Number(pos.y))) {
        this.quickbarPos = { x: Number(pos.x), y: Number(pos.y) };
      }
    } catch { this.quickbarPos = null; }
    this.toolsHidden = readStorage(STORAGE.toolsHidden) === '1';
    this.quickbarVisible = readStorage(STORAGE.quickbarVisible) !== '0';
    this.privateOverlayOn = readStorage(STORAGE.privateOverlay) !== '0';
    this.favorites = this.loadFavorites();
    this.collapsedGroups = this.loadCollapsedGroups();
    this.monochrome = readStorage(STORAGE.monochrome) === '1';
    this.fourBarCountVisible = readStorage(STORAGE.fourBarCount) !== '0';
    this.volumeVisible = readStorage(STORAGE.volumeVisible) !== '0';
    this.root.innerHTML = this.template();
    document.body.appendChild(this.root);
    this.applySidePosition();
    this.applySideWidth();
    this.applyPriceColWidth();
    const self = this;
    window.__liveDesk = {
      get chart() { return self.chart; },
      get widget() { return self.widget; },
      getState: () => ({
        activeId: self.activeId, timeframe: self.activeTf, pinned: self.pinned.slice(),
        pinnedGroups: { focus: self.pinGroups.focus.slice(), watch: self.pinGroups.watch.slice() },
        pinGroupOrder: self.pinGroupOrder.slice(),
        hiddenPinGroups: [...self.hiddenPinGroups],
        chartDrawingsOwner: self.chartOwnerId,
        quotes: self.quotes.size,
        drawings: (() => { try { return self.chart?.getDrawings().length || 0; } catch { return 0; } })(),
      }),
      getReviewContext: (captureImage = true) => self.buildReviewContext(captureImage),
      get privateSnapshot() { return self.privateSnap; },
      get privateState() { return self.privateState; },
      get privateError() { return self.privateError; },
    };
    this.bindStatic();
    this.renderTools();
    this.renderTimeframes();
    this.applyPaneVisibility();
    this.renderQuickbar();
    this.renderQuickPicker();
    this.on(window, 'keydown', (event) => this.onKeydown(event), true);
    this.on(window, 'resize', () => {
      this.applySideWidth();
      this.applyPriceColWidth();
      this.applyQuickbarPosition();
      this.positionQuickPicker();
    });
    this.on(window, 'beforeunload', () => this.saveDrawingsNow());
    this.on(window, 'pagehide', () => this.close());
    onMounted?.();
    // 先把实盘骨架显示出来；一键就绪与行情目录读取在后台继续，不再挡着首屏。
    void this.loadCatalogAfterPrepare(prepare);
  }

  private async loadCatalogAfterPrepare(prepare?: Promise<unknown>): Promise<void> {
    this.setLoading('正在准备行情源…');
    if (prepare) {
      try { await prepare; } catch { /* 准备失败也继续尝试读取已有行情源 */ }
    }
    if (this.closed) return;
    await this.loadCatalog();
  }

  private template(): string {
    return `
      <aside class="live-side">
        <div class="live-side-head">
          <div class="live-brand">
            <span class="live-brand-dot"></span>
            <div>
              <div class="live-brand-title">实时看盘</div>
            </div>
          </div>
          <div class="live-side-head-actions">
            <button class="live-icon-btn" id="live-side-swap" type="button" title="品种栏在右侧，点击移到左侧" aria-label="切换品种栏左右位置" aria-pressed="true">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h15M16 5l3 3-3 3"/><path d="M20 16H5M8 13l-3 3 3 3"/></svg>
            </button>
            <button class="live-switch-btn" id="live-close" type="button" title="切换到历史复盘" aria-label="切换到历史复盘">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h15M16 5l3 3-3 3"/><path d="M20 16H5M8 13l-3 3 3 3"/></svg>
              <span>复盘</span>
            </button>
          </div>
        </div>
        <div class="live-search-wrap">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>
          <input id="live-search" type="search" autocomplete="off" spellcheck="false" placeholder="搜索代码或名称，如 EURUSD、BTC、黄金" aria-label="搜索品种" />
          <button id="live-search-clear" class="live-search-clear live-hidden" type="button" title="清空搜索" aria-label="清空搜索">×</button>
        </div>
        <div class="live-tabs" role="tablist" aria-label="品种列表">
          <button type="button" role="tab" data-tab="pinned" class="active" id="live-tab-pinned">自选 <span id="live-pinned-count">0</span></button>
          <button type="button" role="tab" data-tab="all" id="live-tab-all">全部品种 <span id="live-all-count">0</span></button>
        </div>
        <div class="live-foldbar live-hidden" id="live-foldbar" role="group" aria-label="分类折叠">
          <button type="button" class="live-fold-btn" id="live-cat-expand" title="展开所有品种分类">展开全部</button>
          <button type="button" class="live-fold-btn" id="live-cat-collapse" title="收起所有品种分类，只看分类名和数量">收起全部</button>
        </div>
        <div class="live-list-head" id="live-list-head">
          <span class="live-list-col-name">品种</span>
          <span class="live-list-col-price">
            <span class="live-price-resizer" id="live-price-resizer" role="separator" aria-orientation="vertical" aria-label="调节价格列宽度" aria-valuemin="56" aria-valuemax="180" aria-valuenow="74" tabindex="0" title="拖动调节价格列宽度，双击恢复默认；聚焦后可用左右方向键微调"></span>
            <span>最新价</span>
          </span>
          <span class="live-list-col-actions" aria-hidden="true"></span>
        </div>
        <div class="live-list" id="live-list" aria-label="品种列表"></div>
        <div class="live-source-status" id="live-source-status">正在读取品种列表…</div>
        <div class="live-side-resizer" id="live-side-resizer" role="separator" aria-orientation="vertical" aria-label="调节品种栏宽度" aria-valuemin="220" aria-valuemax="520" aria-valuenow="292" tabindex="0" title="拖动调节品种栏宽度，双击恢复默认；聚焦后可用左右方向键微调"></div>
      </aside>
      <main class="live-main">
        <header class="live-chartbar">
          <div class="live-symbol-head">
            <span class="live-title-icon live-sym-icon" id="live-title-icon" data-letter="?" aria-hidden="true"></span>
            <span class="live-title" id="live-title">—</span>
            <span class="live-source-tag" id="live-source-tag"></span>
            <span class="live-session-tag live-hidden" id="live-session-tag" title="US500 只显示美股常规交易时段：纽约 09:30–16:00（自动跟随夏令时/冬令时），非美盘 K 线已剔除">仅美盘</span>
          </div>
          <div class="live-price-wrap">
            <span class="live-price" id="live-price">—</span>
            <span class="live-change" id="live-change"></span>
            <span class="live-quote-time" id="live-quote-time"></span>
          </div>
          <div class="live-tf" id="live-tfs" role="group" aria-label="周期"></div>
          <button class="live-chip live-alert-btn" id="live-alert-btn" type="button" title="价格警报：声音 + 右下角通知 + 微信推送" aria-haspopup="dialog" aria-expanded="false"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9a6 6 0 1112 0c0 4 1.5 5.5 2 6.5H4c.5-1 2-2.5 2-6.5z"/><path d="M10 19a2.2 2.2 0 004 0"/></svg><span>警报</span><span class="live-alert-badge live-hidden" id="live-alert-badge">0</span></button>
          <button class="live-chip live-private-btn off" id="live-private-btn" type="button" title="实盘只读：在图上画持仓线与挂单线" aria-haspopup="dialog" aria-expanded="false"><i class="live-private-dot"></i><span id="live-private-btn-label">实盘 · 只读</span></button>
          <span class="live-conn" id="live-conn"><i></i><span>连接中…</span></span>
        </header>
        <div class="live-stage">
          <div class="live-tools" id="live-tools" aria-label="画线工具"></div>
          <div class="live-chart-wrap">
            <div class="live-chart-host" id="live-chart-host"></div>
            <div class="live-mini-legend" id="live-mini-legend" aria-hidden="true"><span class="live-mini-sym" id="live-mini-sym">—</span><span class="live-mini-chg flat" id="live-mini-chg">—</span></div>
            <div class="live-loading" id="live-loading"><span class="live-spinner"></span><span id="live-loading-text">正在加载行情…</span></div>
            <div class="live-chart-error live-hidden" id="live-chart-error">
              <div class="live-chart-error-card">
                <div class="live-chart-error-title">这一张图暂时没加载出来</div>
                <div class="live-chart-error-msg" id="live-chart-error-msg"></div>
              </div>
            </div>
            <div class="live-axis-resizer live-hidden" id="live-axis-resizer" role="separator" aria-orientation="vertical" aria-label="调节图表右侧价格轴宽度" aria-valuemin="58" aria-valuemax="180" aria-valuenow="70" tabindex="0" title="拖动调节图表右侧价格轴宽度，双击恢复自动；聚焦后可用左右方向键微调"></div>
            <div class="live-quickbar live-hidden" id="live-quickbar" aria-label="快捷画图栏">
              <button type="button" class="live-quickbar-grip" id="live-quickbar-grip" title="拖动移动快捷栏，双击回到默认位置；聚焦后方向键可移动，Home 复位" aria-label="拖动移动快捷画图栏">
                <svg viewBox="0 0 16 24" width="14" height="20" fill="currentColor" aria-hidden="true"><circle cx="5" cy="7" r="1.4"/><circle cx="11" cy="7" r="1.4"/><circle cx="5" cy="12" r="1.4"/><circle cx="11" cy="12" r="1.4"/><circle cx="5" cy="17" r="1.4"/><circle cx="11" cy="17" r="1.4"/></svg>
              </button>
              <div class="live-quickbar-tools" id="live-quickbar-tools"></div>
              <span class="live-quickbar-sep" aria-hidden="true"></span>
              <div class="live-quickbar-head">
                <button type="button" id="live-quickbar-edit" title="选择常用画图工具" aria-label="选择常用画图工具">＋</button>
                <button type="button" id="live-quickbar-collapse" title="收起快捷画图栏" aria-label="收起快捷画图栏">»</button>
              </div>
            </div>
            <button type="button" class="live-quickbar-open live-hidden" id="live-quickbar-open" title="展开快捷画图栏" aria-label="展开快捷画图栏">
              <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20l4.2-1 10.6-10.6a2 2 0 000-2.8l-.4-.4a2 2 0 00-2.8 0L5 15.8 4 20z"/><path d="M13.5 6.5l4 4"/></svg>
            </button>
            <div class="live-quickpicker live-hidden" id="live-quickpicker" role="dialog" aria-label="选择快捷画图工具">
              <div class="live-quickpicker-head">
                <strong>快捷画图工具</strong>
                <button type="button" id="live-quickpicker-close">完成</button>
              </div>
              <div class="live-quickpicker-grid" id="live-quickpicker-grid"></div>
              <div class="live-quickpicker-foot">
                <button type="button" id="live-quickpicker-reset">恢复默认</button>
                <span id="live-quickpicker-count"></span>
              </div>
            </div>
            <div class="live-private-card live-hidden" id="live-private-card" aria-live="polite"></div>
            <div class="live-private-panel live-hidden" id="live-private-panel" role="dialog" aria-label="币安实盘只读设置">
              <div class="live-private-panel-head">
                <strong>币安实盘 <span>只读 · 不下单</span></strong>
                <button type="button" id="live-private-close" title="关闭" aria-label="关闭币安实盘设置">×</button>
              </div>
              <div class="live-private-body" id="live-private-body"></div>
            </div>
            <div class="live-alert-panel live-hidden" id="live-alert-panel" role="dialog" aria-label="价格警报设置">
              <div class="live-alert-head">
                <strong>价格警报 <span>只读提醒 · 不下单</span></strong>
                <button type="button" id="live-alert-close" title="关闭" aria-label="关闭价格警报设置">×</button>
              </div>
              <div class="live-alert-engine" id="live-alert-engine">正在读取警报状态…</div>
              <div class="la-section">
                <div class="la-section-title">新增警报 <span id="live-alert-form-mode"></span></div>
                <form id="live-alert-form" autocomplete="off" novalidate>
                  <div class="la-grid">
                    <label class="lvp-field la-span-2"><span>品种（当前图表 + 自选）</span><select id="live-alert-symbol"></select></label>
                    <label class="lvp-field"><span>方向</span><select id="live-alert-direction"><option value="above">向上突破（≥ 目标价）</option><option value="below">向下跌破（≤ 目标价）</option></select></label>
                    <label class="lvp-field"><span>目标价</span><input id="live-alert-price" type="number" step="any" min="0" inputmode="decimal" placeholder="例如 3400.00" /></label>
                    <label class="lvp-field la-span-2"><span>备注（可选）</span><input id="live-alert-note" type="text" maxlength="80" placeholder="例如：前高压力 / 止损位" /></label>
                  </div>
                  <div class="la-checks">
                    <label class="la-check"><input type="checkbox" id="live-alert-once" checked /> 只提醒一次（触发后自动停用）</label>
                    <label class="la-check"><input type="checkbox" id="live-alert-desktop" checked /> 桌面提醒（声音 + 右下角）</label>
                    <label class="la-check"><input type="checkbox" id="live-alert-push" checked /> 微信推送（手机）</label>
                  </div>
                  <div class="lvp-error" id="live-alert-form-error" role="alert"></div>
                  <div class="lvp-actions la-form-actions">
                    <button type="button" id="live-alert-cancel-edit" class="live-hidden">取消编辑</button>
                    <button type="submit" class="lvp-primary" id="live-alert-submit">添加警报</button>
                  </div>
                </form>
              </div>
              <div class="la-section">
                <div class="la-section-title">我的警报 <span id="live-alert-count"></span></div>
                <div class="la-rules" id="live-alert-rules"></div>
              </div>
              <div class="la-section">
                <div class="la-section-title">微信推送（手机） <span id="live-alert-push-state"></span></div>
                <form id="live-alert-push-form" autocomplete="off" novalidate>
                  <div class="la-grid">
                    <label class="lvp-field la-span-2"><span>推送服务</span><select id="live-alert-push-provider"><option value="serverchan">Server酱 Turbo（微信扫码即用，免费 5 条/天）</option><option value="pushplus">PushPlus 推送加（免费约 200 条/天，需实名）</option></select></label>
                    <label class="lvp-field la-span-2"><span id="live-alert-push-token-label">SendKey（含密钥，只保存在本机）</span><input id="live-alert-push-token" type="password" spellcheck="false" autocomplete="new-password" placeholder="粘贴 SCT 开头的 SendKey" /></label>
                  </div>
                  <div class="lvp-error" id="live-alert-push-error" role="alert"></div>
                  <div class="lvp-actions la-channel-actions">
                    <button type="button" id="live-alert-push-clear" class="lvp-danger live-hidden">清除</button>
                    <button type="button" id="live-alert-push-test">发送测试</button>
                    <button type="submit" class="lvp-primary" id="live-alert-push-save">保存</button>
                  </div>
                </form>
                <div class="la-test-result" id="live-alert-push-msg"></div>
              </div>
              <div class="la-section">
                <div class="la-section-title">桌面提醒 <span>Windows 原生通知 + 提示音</span></div>
                <div class="la-desktop-row"><button type="button" id="live-alert-test-desktop">测试桌面提醒</button></div>
                <div class="la-test-result" id="live-alert-desktop-msg"></div>
              </div>
              <div class="la-section">
                <div class="la-section-title">最近触发 <span id="live-alert-events-count"></span></div>
                <div class="la-events" id="live-alert-events"></div>
              </div>
            </div>
            <div class="live-alert-toast live-hidden" id="live-alert-toast" role="alert" aria-live="assertive"></div>
          </div>
        </div>
      </main>`;
  }

  private bindStatic(): void {
    const close = this.$('live-close');
    close.addEventListener('click', () => void this.switchToReview());
    const search = this.$('live-search') as HTMLInputElement;
    search.addEventListener('input', () => {
      if (this.searchDebounce != null) window.clearTimeout(this.searchDebounce);
      this.searchDebounce = window.setTimeout(() => {
        this.searchQuery = search.value.trim().toLowerCase();
        this.$('live-search-clear').classList.toggle('live-hidden', !this.searchQuery);
        this.renderSidebar();
      }, 100);
    });
    this.$('live-search-clear').addEventListener('click', () => {
      search.value = '';
      this.searchQuery = '';
      this.$('live-search-clear').classList.add('live-hidden');
      this.renderSidebar();
      search.focus();
    });
    this.root.querySelectorAll<HTMLButtonElement>('.live-tabs button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab === 'all' ? 'all' : 'pinned';
        this.activeTab = tab;
        search.value = '';
        this.searchQuery = '';
        this.$('live-search-clear').classList.add('live-hidden');
        this.root.querySelectorAll<HTMLButtonElement>('.live-tabs button').forEach((item) => item.classList.toggle('active', item === btn));
        this.renderSidebar();
      });
    });
    this.$('live-cat-expand').addEventListener('click', () => this.setAllGroupsCollapsed(false));
    this.$('live-cat-collapse').addEventListener('click', () => this.setAllGroupsCollapsed(true));
    const list = this.$('live-list');
    list.addEventListener('pointerdown', (event) => {
      if (this.onPinGroupDragStart(event)) return;
      this.onPinDragStart(event);
    });
    list.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const pinHead = target?.closest<HTMLElement>('.live-pin-group-head');
      if (pinHead) {
        event.preventDefault();
        event.stopPropagation();
        const group = pinHead.dataset.pinGroup === 'watch' ? 'watch' : 'focus';
        this.togglePinGroupHidden(group);
        return;
      }
      const groupHead = target?.closest<HTMLElement>('.live-group-head');
      if (groupHead) {
        event.preventDefault();
        event.stopPropagation();
        const key = groupHead.dataset.liveGroup || '';
        if (key) this.toggleGroupCollapsed(key);
        return;
      }
      const actionEl = target?.closest<HTMLElement>('[data-live-action]');
      if (!actionEl) return;
      const id = actionEl.dataset.id || '';
      if (!id || !this.symbols.has(id)) return;
      event.preventDefault();
      event.stopPropagation();
      const action = actionEl.dataset.liveAction;
      if (action === 'pin') this.togglePinned(id);
      else void this.switchSymbol(id);
    });
    list.addEventListener('keydown', (event) => {
      const target0 = event.target as HTMLElement | null;
      const pinHead = target0?.closest<HTMLElement>('.live-pin-group-head');
      if (pinHead) {
        // 焦点在自选分组标题上时：← 隐藏（收起）该分组，→ 展开该分组
        const group: PinGroupKey = pinHead.dataset.pinGroup === 'watch' ? 'watch' : 'focus';
        const hiddenNow = this.hiddenPinGroups.has(group);
        if (event.key === 'ArrowLeft' && !hiddenNow) { event.preventDefault(); event.stopPropagation(); this.togglePinGroupHidden(group); }
        else if (event.key === 'ArrowRight' && hiddenNow) { event.preventDefault(); event.stopPropagation(); this.togglePinGroupHidden(group); }
        return;
      }
      // 焦点在分类标题上时：← 收起当前分类，→ 展开当前分类（Enter / 空格由按钮原生切换）。
      const target = event.target as HTMLElement | null;
      const head = target?.closest<HTMLElement>('.live-group-head');
      if (!head) return;
      const key = head.dataset.liveGroup || '';
      if (!key) return;
      const collapsed = this.collapsedGroups.has(key);
      if (event.key === 'ArrowLeft' && !collapsed) {
        event.preventDefault();
        event.stopPropagation();
        this.setGroupCollapsed(key, true);
      } else if (event.key === 'ArrowRight' && collapsed) {
        event.preventDefault();
        event.stopPropagation();
        this.setGroupCollapsed(key, false);
      }
    });
    const onPinMove = (event: PointerEvent) => {
      if (this.groupDragState) this.onPinGroupDragMove(event);
      else this.onPinDragMove(event);
    };
    const onPinUp = (event: PointerEvent) => {
      if (this.groupDragState) this.onPinGroupDragEnd(event, false);
      else this.onPinDragEnd(event, false);
    };
    const onPinCancel = (event: PointerEvent) => {
      if (this.groupDragState) this.onPinGroupDragEnd(event, true);
      else this.onPinDragEnd(event, true);
    };
    const onPinEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (this.groupDragState) this.finishPinGroupDrag(true);
      else if (this.dragState) this.finishPinDrag(true);
    };
    window.addEventListener('pointermove', onPinMove, { passive: false });
    window.addEventListener('pointerup', onPinUp);
    window.addEventListener('pointercancel', onPinCancel);
    window.addEventListener('keydown', onPinEscape, true);
    this.cleanup.push(() => {
      window.removeEventListener('pointermove', onPinMove);
      window.removeEventListener('pointerup', onPinUp);
      window.removeEventListener('pointercancel', onPinCancel);
      window.removeEventListener('keydown', onPinEscape, true);
    });
    this.$('live-side-swap').addEventListener('click', () => this.toggleSidePosition());
    this.bindSideResizer();
    this.bindPriceColResizer();
    this.bindChartAxisResizer();
    this.bindQuickbarDrag();
    this.$('live-quickbar-edit').addEventListener('click', (event) => {
      event.stopPropagation();
      this.setQuickPickerOpen(!this.quickPickerOpen);
    });
    this.$('live-quickbar-collapse').addEventListener('click', () => this.setQuickbarVisible(false));
    this.$('live-quickbar-open').addEventListener('click', () => this.setQuickbarVisible(true));
    this.$('live-quickpicker-close').addEventListener('click', () => this.setQuickPickerOpen(false));
    this.$('live-quickpicker-reset').addEventListener('click', () => {
      this.favorites = DEFAULT_FAVORITE_TOOL_IDS.filter((id) => !!TOOL_MAP[id]).slice();
      this.saveFavorites();
      this.renderQuickbar();
      this.renderQuickPicker();
    });
    this.$('live-quickbar-tools').addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const btn = target?.closest<HTMLButtonElement>('[data-live-quick-tool]');
      const id = btn?.dataset.liveQuickTool as ToolId | undefined;
      if (id && TOOL_MAP[id]) this.selectTool(id);
    });
    this.$('live-quickpicker-grid').addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const btn = target?.closest<HTMLButtonElement>('[data-live-pick-tool]');
      const id = btn?.dataset.livePickTool as ToolId | undefined;
      if (id && TOOL_MAP[id]) this.toggleFavorite(id);
    });
    const onDocPointerDown = (event: PointerEvent) => {
      if (!this.quickPickerOpen) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('#live-quickpicker') || target.closest('#live-quickbar-edit')) return;
      this.setQuickPickerOpen(false);
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    this.cleanup.push(() => document.removeEventListener('pointerdown', onDocPointerDown, true));
    this.$('live-chart-error').addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('#live-chart-retry')) void this.reloadActive();
    });
    this.feed.onData = (id, error) => {
      if (id !== this.activeId) return;
      if (error) this.showChartError(error);
      else {
        this.hideLoading();
        this.hideChartError();
      }
    };
    this.feed.onConnection = (id, state, error) => {
      if (id !== this.activeId) return;
      this.feedState = state;
      this.feedError = error || '';
      this.updateHeader();
    };
    // 当前图表的 K 线 poll 比自选报价更快：最新一根 K 线的收盘价变化时，立即同步顶栏现价（不等下一次批量报价）。
    this.feed.onTick = (id, price) => {
      if (this.closed) return;
      const meta = this.symbols.get(id);
      if (!meta) return;
      const prev = this.quotes.get(id);
      if (prev && prev.price === price) return;
      this.quotes.set(id, {
        id, symbol: meta.symbol, price, changePct: prev?.changePct ?? meta.changePct ?? null,
        ts: Date.now(),
      });
      if (id === this.activeId) this.updateRowQuotes();
      this.updateHeader();
    };
    // 从最小化/后台恢复时立刻补一次报价与实盘查询；平时后台轮询也一直保持，不靠这一下
    const wakeFeeds = () => {
      if (this.closed) return;
      void this.pollQuotesNow();
      void this.pollPrivateNow();
    };
    const onVisibility = () => { if (!document.hidden) wakeFeeds(); };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', wakeFeeds);
    this.cleanup.push(() => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', wakeFeeds);
    });
    this.bindPrivate();
    this.bindAlerts();
  }

  private renderTools(): void {
    const host = this.$('live-tools');
    host.innerHTML = ALL_TOOLS.map((tool) => {
      const active = tool.id === this.currentTool ? ' active' : '';
      return `<button type="button" class="live-tool-btn${active}" data-live-tool="${esc(tool.id)}" title="${esc(tool.title)}" aria-label="${esc(tool.label)}" aria-pressed="${tool.id === this.currentTool}">
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${tool.icon}</svg>
      </button>`;
    }).join('');
    host.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const btn = target?.closest<HTMLButtonElement>('[data-live-tool]');
      if (btn?.dataset.liveTool) this.selectTool(btn.dataset.liveTool as ToolId);
    });
  }

  private renderTimeframes(): void {
    const host = this.$('live-tfs');
    host.innerHTML = TF_LIST.map((tf) => `<button type="button" data-live-tf="${tf.id}" class="${tf.id === this.activeTf ? 'active' : ''}" title="${esc(tf.title)}">${esc(tf.label)}</button>`).join('');
    host.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const btn = target?.closest<HTMLButtonElement>('[data-live-tf]');
      const tf = btn?.dataset.liveTf as LiveTf | undefined;
      if (tf && TF_VALUES.has(tf)) void this.switchTimeframe(tf);
    });
  }

  private updateToolButtons(): void {
    this.root.querySelectorAll<HTMLButtonElement>('[data-live-tool]').forEach((btn) => {
      const active = btn.dataset.liveTool === this.currentTool;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    this.root.querySelectorAll<HTMLButtonElement>('[data-live-quick-tool]').forEach((btn) => {
      const active = btn.dataset.liveQuickTool === this.currentTool;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  /* ───────────── 面板显隐与快捷画图栏 ───────────── */

  private loadFavorites(): ToolId[] {
    let stored: unknown = null;
    try { stored = JSON.parse(readStorage(FAVORITES_STORAGE_KEY) || 'null'); } catch { stored = null; }
    if (Array.isArray(stored)) {
      const seen = new Set<string>();
      const valid = stored.map(String).filter((id): id is ToolId => {
        if (id === 'select' || !TOOL_MAP[id] || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      // 与复盘台共用同一份收藏工具：复盘台里改过顺序/增删，这里也直接生效。
      if (valid.length > 0) return valid;
    }
    return DEFAULT_FAVORITE_TOOL_IDS.filter((id) => id !== 'select' && !!TOOL_MAP[id]).slice();
  }

  private saveFavorites(): void {
    writeStorage(FAVORITES_STORAGE_KEY, JSON.stringify(this.favorites));
  }

  private toggleFavorite(id: ToolId): void {
    if (id === 'select' || !TOOL_MAP[id]) return;
    const index = this.favorites.indexOf(id);
    if (index >= 0) this.favorites.splice(index, 1);
    else this.favorites.push(id);
    this.saveFavorites();
    this.renderQuickbar();
    this.renderQuickPicker();
  }

  private renderQuickbar(): void {
    const host = this.$('live-quickbar-tools');
    if (!host) return;
    if (this.favorites.length === 0) {
      host.innerHTML = '<button type="button" class="live-quick-empty" id="live-quick-empty-add" title="点＋选择常用画图工具">＋</button>';
      host.querySelector('#live-quick-empty-add')?.addEventListener('click', (event) => {
        event.stopPropagation();
        this.setQuickPickerOpen(true);
      });
    } else {
      host.innerHTML = this.favorites.map((id) => {
        const tool = TOOL_MAP[id];
        if (!tool) return '';
        const active = id === this.currentTool;
        return `<button type="button" class="live-quick-btn${active ? ' active' : ''}" data-live-quick-tool="${esc(id)}" title="${esc(tool.title)}" aria-label="${esc(tool.label)}" aria-pressed="${active}">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${tool.icon}</svg>
        </button>`;
      }).join('');
    }
    const bar = this.$('live-quickbar');
    const openBtn = this.$('live-quickbar-open');
    bar.classList.toggle('live-hidden', !this.quickbarVisible);
    openBtn.classList.toggle('live-hidden', this.quickbarVisible);
    this.updateToolButtons();
    this.applyQuickbarPosition();
    if (this.quickPickerOpen) this.positionQuickPicker();
  }

  private renderQuickPicker(): void {
    const grid = this.$('live-quickpicker-grid');
    const count = this.$('live-quickpicker-count');
    if (!grid) return;
    const chosen = new Set(this.favorites);
    grid.innerHTML = ALL_TOOLS.filter((tool) => tool.id !== 'select').map((tool) => {
      const on = chosen.has(tool.id);
      return `<button type="button" class="live-pick-item${on ? ' on' : ''}" data-live-pick-tool="${esc(tool.id)}" title="${esc(tool.title)}" aria-pressed="${on}">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${tool.icon}</svg>
        <span class="live-pick-name">${esc(tool.label)}</span>
        <span class="live-pick-check">${on ? '✓' : ''}</span>
      </button>`;
    }).join('');
    if (count) count.textContent = `已选 ${this.favorites.length} 个`;
  }

  private setQuickPickerOpen(open: boolean): void {
    this.quickPickerOpen = open;
    this.$('live-quickpicker').classList.toggle('live-hidden', !open);
    if (open) {
      this.renderQuickPicker();
      this.positionQuickPicker();
    }
  }

  private setQuickbarVisible(visible: boolean): void {
    this.quickbarVisible = visible;
    writeStorage(STORAGE.quickbarVisible, visible ? '1' : '0');
    if (!visible) this.setQuickPickerOpen(false);
    this.renderQuickbar();
  }

  private togglePane(pane: 'side' | 'tools'): void {
    if (pane === 'side') {
      this.sideHidden = !this.sideHidden;
      writeStorage(STORAGE.sideHidden, this.sideHidden ? '1' : '0');
    } else {
      this.toolsHidden = !this.toolsHidden;
      writeStorage(STORAGE.toolsHidden, this.toolsHidden ? '1' : '0');
    }
    this.applyPaneVisibility();
    this.applyPriceColWidth();
    this.applyQuickbarPosition();
  }

  private toggleSidePosition(): void {
    this.sideRight = !this.sideRight;
    writeStorage(STORAGE.sideRight, this.sideRight ? '1' : '0');
    this.applySidePosition();
  }

  /** 品种栏放左侧还是右侧：只切根节点 class，宽度、隐藏、拖拽都继续用同一套状态。 */
  private applySidePosition(): void {
    this.root.classList.toggle('live-side-right', this.sideRight);
    this.root.classList.toggle('live-side-left', !this.sideRight);
    const swap = this.root.querySelector<HTMLElement>('#live-side-swap');
    if (swap) {
      const label = this.sideRight ? '品种栏在右侧，点击移到左侧' : '品种栏在左侧，点击移到右侧';
      swap.title = label;
      swap.setAttribute('aria-label', label);
      swap.setAttribute('aria-pressed', String(this.sideRight));
    }
    this.applyPaneVisibility();
    this.applySideWidth();
  }

  private applyPaneVisibility(): void {
    this.root.classList.toggle('live-side-hidden', this.sideHidden);
    this.root.classList.toggle('live-tools-hidden', this.toolsHidden);
  }

  private sideMaxWidth(): number {
    const rootWidth = this.root.clientWidth || window.innerWidth || 1440;
    return Math.max(SIDE_MIN_WIDTH, Math.min(SIDE_MAX_WIDTH, rootWidth - SIDE_MAIN_MIN_WIDTH));
  }

  private currentSideWidth(): number {
    const side = this.root.querySelector<HTMLElement>('.live-side');
    return side ? side.getBoundingClientRect().width : SIDE_MIN_WIDTH;
  }

  private applySideWidth(width?: number, persist = true): void {
    const max = this.sideMaxWidth();
    if (width !== undefined) {
      this.sideWidth = Math.round(Math.min(max, Math.max(SIDE_MIN_WIDTH, width)));
      if (persist) writeStorage(STORAGE.sideWidth, String(this.sideWidth));
    }
    const applied = this.sideWidth == null
      ? null
      : Math.round(Math.min(max, Math.max(SIDE_MIN_WIDTH, this.sideWidth)));
    if (applied == null) this.root.style.removeProperty('--live-side-width');
    else this.root.style.setProperty('--live-side-width', `${applied}px`);
    const resizer = this.root.querySelector<HTMLElement>('#live-side-resizer');
    if (resizer) {
      resizer.setAttribute('aria-valuemin', String(SIDE_MIN_WIDTH));
      resizer.setAttribute('aria-valuemax', String(Math.round(max)));
      resizer.setAttribute('aria-valuenow', String(Math.round(applied ?? this.currentSideWidth())));
    }
    this.applyPriceColWidth();
    this.applyQuickbarPosition();
  }

  private resetSideWidth(): void {
    this.sideWidth = null;
    try { localStorage.removeItem(STORAGE.sideWidth); } catch { /* ignore */ }
    this.applySideWidth();
  }

  private bindSideResizer(): void {
    const resizer = this.$('live-side-resizer');
    resizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || this.sideHidden) return;
      event.stopPropagation();
      this.resizePointerId = event.pointerId;
      this.resizeStartX = event.clientX;
      this.resizeStartWidth = this.currentSideWidth();
      this.root.classList.add('live-side-resizing');
      try { resizer.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      try { resizer.focus({ preventScroll: true }); } catch { /* ignore */ }
    });
    resizer.addEventListener('pointermove', (event) => {
      if (this.resizePointerId !== event.pointerId) return;
      const delta = event.clientX - this.resizeStartX;
      // 品种栏在右侧时，分隔条往左拖才是变宽
      this.applySideWidth(this.resizeStartWidth + (this.sideRight ? -delta : delta), false);
    });
    const finish = (event: PointerEvent) => {
      if (this.resizePointerId !== event.pointerId) return;
      this.resizePointerId = null;
      this.root.classList.remove('live-side-resizing');
      if (this.sideWidth != null) writeStorage(STORAGE.sideWidth, String(this.sideWidth));
      try { if (resizer.hasPointerCapture(event.pointerId)) resizer.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    };
    resizer.addEventListener('pointerup', finish);
    resizer.addEventListener('pointercancel', finish);
    resizer.addEventListener('lostpointercapture', (event) => {
      if (this.resizePointerId !== event.pointerId) return;
      this.resizePointerId = null;
      this.root.classList.remove('live-side-resizing');
      if (this.sideWidth != null) writeStorage(STORAGE.sideWidth, String(this.sideWidth));
    });
    resizer.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.resetSideWidth();
    });
    resizer.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      event.stopPropagation();
      let next = this.currentSideWidth();
      if (event.key === 'Home') next = SIDE_MIN_WIDTH;
      else if (event.key === 'End') next = this.sideMaxWidth();
      else {
        const horizontal = event.key === 'ArrowRight' ? 1 : -1;
        // 在右侧时，方向键仍然按"分隔条往哪边移"直觉：→ 变窄，← 变宽
        const grow = this.sideRight ? -horizontal : horizontal;
        next += grow * (event.shiftKey ? SIDE_KEY_STEP * 2 : SIDE_KEY_STEP);
      }
      this.applySideWidth(next);
    });
  }

  /* ───────────── 品种栏价格列宽度 ───────────── */

  private priceColDefaultWidth(): number {
    const rootWidth = this.root.clientWidth || window.innerWidth || 1440;
    return rootWidth <= 1120 ? 66 : 74;
  }

  private currentPriceColWidth(): number {
    const head = this.root.querySelector<HTMLElement>('.live-list-col-price');
    const width = head?.getBoundingClientRect().width || 0;
    return width > 0 ? width : this.priceColDefaultWidth();
  }

  private priceColMaxWidth(): number {
    let sideWidth = this.currentSideWidth();
    if (sideWidth <= 0) {
      const rootWidth = this.root.clientWidth || window.innerWidth || 1440;
      sideWidth = this.sideWidth ?? (rootWidth <= 1120 ? 252 : 292);
    }
    return Math.max(PRICE_COL_MIN_WIDTH, Math.min(PRICE_COL_MAX_WIDTH, sideWidth - PRICE_COL_RESERVED_WIDTH));
  }

  private applyPriceColWidth(width?: number, persist = true): void {
    const max = this.priceColMaxWidth();
    if (width !== undefined) {
      this.priceColWidth = Math.round(Math.min(max, Math.max(PRICE_COL_MIN_WIDTH, width)));
      if (persist) writeStorage(STORAGE.priceColWidth, String(this.priceColWidth));
    }
    const applied = this.priceColWidth == null
      ? null
      : Math.round(Math.min(max, Math.max(PRICE_COL_MIN_WIDTH, this.priceColWidth)));
    if (applied == null) this.root.style.removeProperty('--live-price-col-w');
    else this.root.style.setProperty('--live-price-col-w', `${applied}px`);
    const resizer = this.root.querySelector<HTMLElement>('#live-price-resizer');
    if (resizer) {
      resizer.setAttribute('aria-valuemin', String(PRICE_COL_MIN_WIDTH));
      resizer.setAttribute('aria-valuemax', String(Math.round(max)));
      resizer.setAttribute('aria-valuenow', String(Math.round(applied ?? this.currentPriceColWidth())));
    }
  }

  private resetPriceColWidth(): void {
    this.priceColWidth = null;
    try { localStorage.removeItem(STORAGE.priceColWidth); } catch { /* ignore */ }
    this.applyPriceColWidth();
  }

  private bindPriceColResizer(): void {
    const resizer = this.$('live-price-resizer');
    resizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || this.sideHidden) return;
      event.stopPropagation();
      this.priceColPointerId = event.pointerId;
      this.priceColStartX = event.clientX;
      this.priceColStartWidth = this.currentPriceColWidth();
      this.root.classList.add('live-price-col-resizing');
      try { resizer.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      try { resizer.focus({ preventScroll: true }); } catch { /* ignore */ }
    });
    resizer.addEventListener('pointermove', (event) => {
      if (this.priceColPointerId !== event.pointerId) return;
      const delta = event.clientX - this.priceColStartX;
      // 分隔线是价格列的左边缘：往左拖变宽，往右拖变窄
      this.applyPriceColWidth(this.priceColStartWidth - delta, false);
    });
    const finish = (event: PointerEvent) => {
      if (this.priceColPointerId !== event.pointerId) return;
      this.priceColPointerId = null;
      this.root.classList.remove('live-price-col-resizing');
      if (this.priceColWidth != null) writeStorage(STORAGE.priceColWidth, String(this.priceColWidth));
      try { if (resizer.hasPointerCapture(event.pointerId)) resizer.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    };
    resizer.addEventListener('pointerup', finish);
    resizer.addEventListener('pointercancel', finish);
    resizer.addEventListener('lostpointercapture', (event) => {
      if (this.priceColPointerId !== event.pointerId) return;
      this.priceColPointerId = null;
      this.root.classList.remove('live-price-col-resizing');
      if (this.priceColWidth != null) writeStorage(STORAGE.priceColWidth, String(this.priceColWidth));
    });
    resizer.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.resetPriceColWidth();
    });
    resizer.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      event.stopPropagation();
      let next = this.currentPriceColWidth();
      if (event.key === 'Home') next = PRICE_COL_MIN_WIDTH;
      else if (event.key === 'End') next = this.priceColMaxWidth();
      else next += (event.key === 'ArrowLeft' ? 1 : -1) * (event.shiftKey ? PRICE_COL_KEY_STEP * 2 : PRICE_COL_KEY_STEP);
      this.applyPriceColWidth(next);
    });
  }

  /* ───────────── 快捷画图栏：横向 + 自由拖动定位 ───────────── */

  private quickbarWrap(): HTMLElement | null {
    return this.root.querySelector<HTMLElement>('.live-chart-wrap');
  }

  private applyQuickbarPosition(): void {
    const bar = this.root.querySelector<HTMLElement>('#live-quickbar');
    const openBtn = this.root.querySelector<HTMLElement>('#live-quickbar-open');
    const wrap = this.quickbarWrap();
    if (!bar || !wrap) return;
    if (!bar.classList.contains('live-hidden')) {
      if (this.quickbarPos == null) {
        bar.style.removeProperty('left');
        bar.style.removeProperty('top');
        bar.style.removeProperty('transform');
        bar.classList.remove('live-quickbar-positioned');
        const wr = wrap.getBoundingClientRect();
        const br = bar.getBoundingClientRect();
        this.quickbarCurrent = { x: Math.round(br.left - wr.left), y: Math.round(br.top - wr.top) };
        if (this.quickPickerOpen) this.positionQuickPicker();
      } else {
        const wr = wrap.getBoundingClientRect();
        const br = bar.getBoundingClientRect();
        const maxX = Math.max(QUICKBAR_MARGIN, wr.width - br.width - QUICKBAR_MARGIN);
        const maxY = Math.max(QUICKBAR_MARGIN, wr.height - br.height - QUICKBAR_MARGIN);
        const x = Math.round(Math.min(maxX, Math.max(QUICKBAR_MARGIN, this.quickbarPos.x)));
        const y = Math.round(Math.min(maxY, Math.max(QUICKBAR_MARGIN, this.quickbarPos.y)));
        bar.style.left = `${x}px`;
        bar.style.top = `${y}px`;
        bar.style.transform = 'none';
        bar.classList.add('live-quickbar-positioned');
        this.quickbarCurrent = { x, y };
        if (this.quickPickerOpen) this.positionQuickPicker();
      }
    }
    // 收起后的小铅笔按钮也留在快捷栏最后所在的位置，避免用户移动后收起又跳回右上角
    if (openBtn && !openBtn.classList.contains('live-hidden')) {
      if (this.quickbarPos == null) {
        openBtn.style.removeProperty('left');
        openBtn.style.removeProperty('top');
        openBtn.style.removeProperty('right');
      } else {
        const wr = wrap.getBoundingClientRect();
        const ob = openBtn.getBoundingClientRect();
        const maxX = Math.max(QUICKBAR_MARGIN, wr.width - ob.width - QUICKBAR_MARGIN);
        const maxY = Math.max(QUICKBAR_MARGIN, wr.height - ob.height - QUICKBAR_MARGIN);
        const x = Math.round(Math.min(maxX, Math.max(QUICKBAR_MARGIN, this.quickbarPos.x)));
        const y = Math.round(Math.min(maxY, Math.max(QUICKBAR_MARGIN, this.quickbarPos.y)));
        openBtn.style.left = `${x}px`;
        openBtn.style.top = `${y}px`;
        openBtn.style.right = 'auto';
      }
    }
  }

  private resetQuickbarPosition(): void {
    this.quickbarPos = null;
    this.quickbarCurrent = null;
    try { localStorage.removeItem(STORAGE.quickbarPos); } catch { /* ignore */ }
    this.applyQuickbarPosition();
  }

  private moveQuickbarBy(dx: number, dy: number): void {
    const bar = this.root.querySelector<HTMLElement>('#live-quickbar');
    const wrap = this.quickbarWrap();
    if (!bar || !wrap || bar.classList.contains('live-hidden')) return;
    const current = this.quickbarCurrent ?? (() => {
      const wr = wrap.getBoundingClientRect(); const br = bar.getBoundingClientRect();
      return { x: Math.round(br.left - wr.left), y: Math.round(br.top - wr.top) };
    })();
    this.quickbarPos = { x: current.x + dx, y: current.y + dy };
    this.applyQuickbarPosition();
    if (this.quickbarCurrent) writeStorage(STORAGE.quickbarPos, JSON.stringify(this.quickbarCurrent));
  }

  private positionQuickPicker(): void {
    const picker = this.root.querySelector<HTMLElement>('#live-quickpicker');
    const wrap = this.quickbarWrap();
    const bar = this.root.querySelector<HTMLElement>('#live-quickbar');
    if (!picker || !wrap || !bar || picker.classList.contains('live-hidden') || bar.classList.contains('live-hidden')) return;
    const wr = wrap.getBoundingClientRect();
    const br = bar.getBoundingClientRect();
    const pw = picker.offsetWidth || 312;
    const ph = picker.offsetHeight || 360;
    const margin = QUICKBAR_MARGIN;
    const maxLeft = Math.max(margin, wr.width - pw - margin);
    const left = Math.min(maxLeft, Math.max(margin, (br.left - wr.left) + (br.width - pw) / 2));
    const below = (br.bottom - wr.top) + 8;
    const above = (br.top - wr.top) - ph - 8;
    const top = below + ph + margin <= wr.height ? below : Math.max(margin, above);
    picker.style.left = `${Math.round(left)}px`;
    picker.style.top = `${Math.round(top)}px`;
    picker.style.right = 'auto';
  }

  private bindQuickbarDrag(): void {
    const bar = this.$('live-quickbar');
    const grip = this.$('live-quickbar-grip');
    grip.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      const wrap = this.quickbarWrap();
      if (!wrap) return;
      const wr = wrap.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      this.quickbarPointerId = event.pointerId;
      this.quickbarStartX = event.clientX;
      this.quickbarStartY = event.clientY;
      this.quickbarStartLeft = this.quickbarCurrent?.x ?? Math.round(br.left - wr.left);
      this.quickbarStartTop = this.quickbarCurrent?.y ?? Math.round(br.top - wr.top);
      this.quickbarMoved = false;
      this.root.classList.add('live-quickbar-dragging');
      try { grip.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      try { grip.focus({ preventScroll: true }); } catch { /* ignore */ }
    });
    grip.addEventListener('pointermove', (event) => {
      if (this.quickbarPointerId !== event.pointerId) return;
      const dx = event.clientX - this.quickbarStartX;
      const dy = event.clientY - this.quickbarStartY;
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      this.quickbarMoved = true;
      this.quickbarPos = { x: this.quickbarStartLeft + dx, y: this.quickbarStartTop + dy };
      this.applyQuickbarPosition();
    });
    const finish = (event: PointerEvent) => {
      if (this.quickbarPointerId !== event.pointerId) return;
      this.quickbarPointerId = null;
      this.root.classList.remove('live-quickbar-dragging');
      if (this.quickbarMoved && this.quickbarCurrent) {
        this.quickbarPos = { ...this.quickbarCurrent };
        writeStorage(STORAGE.quickbarPos, JSON.stringify(this.quickbarPos));
      } else if (!this.quickbarMoved && this.quickbarPos == null) {
        this.quickbarCurrent = null;
      }
      try { if (grip.hasPointerCapture(event.pointerId)) grip.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    };
    grip.addEventListener('pointerup', finish);
    grip.addEventListener('pointercancel', finish);
    grip.addEventListener('lostpointercapture', (event) => {
      if (this.quickbarPointerId !== event.pointerId) return;
      this.quickbarPointerId = null;
      this.root.classList.remove('live-quickbar-dragging');
      if (this.quickbarMoved && this.quickbarCurrent) {
        this.quickbarPos = { ...this.quickbarCurrent };
        writeStorage(STORAGE.quickbarPos, JSON.stringify(this.quickbarPos));
      }
    });
    grip.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.resetQuickbarPosition();
    });
    grip.addEventListener('keydown', (event) => {
      const step = event.shiftKey ? QUICKBAR_KEY_STEP * 2 : QUICKBAR_KEY_STEP;
      if (event.key === 'Home') {
        event.preventDefault(); event.stopPropagation(); this.resetQuickbarPosition(); return;
      }
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      event.preventDefault();
      event.stopPropagation();
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      this.moveQuickbarBy(dx, dy);
    });
  }

  /* ───────────── 图表右侧价格轴宽度 ───────────── */

  private currentChartAxisWidth(): number {
    const internals = this.chart as unknown as ChartAxisInternals | null;
    return Math.round(Number(internals?.priceAxisWidth) || 70);
  }

  private updateAxisResizerView(width: number): void {
    const applied = Math.round(width);
    this.root.style.setProperty('--live-axis-width', `${applied}px`);
    const resizer = this.root.querySelector<HTMLElement>('#live-axis-resizer');
    if (!resizer) return;
    resizer.setAttribute('aria-valuemin', String(CHART_AXIS_MIN_WIDTH));
    resizer.setAttribute('aria-valuemax', String(CHART_AXIS_MAX_WIDTH));
    resizer.setAttribute('aria-valuenow', String(applied));
  }

  /**
   * TradeCanvas 会按标签自动计算价格轴宽度（最低 70px）。这里在它的计算之后套上用户设定值，
   * 仍保留自然宽度用于“恢复自动”；引擎升级后若私有结构变化，则安全回退到自动模式。
   */
  private installChartAxisWidthControl(c: Chart): void {
    const host = c as unknown as ChartAxisInternals;
    if (typeof host.fitPriceAxisWidth !== 'function' || !host.layoutManager?.setPriceAxisWidth || !host.viewport?.setPriceAxisWidth || !host.panes?.resolved) return;
    const originalFit = host.fitPriceAxisWidth.bind(c);
    host.fitPriceAxisWidth = () => {
      const before = Number(host.priceAxisWidth) || 70;
      originalFit();
      const natural = Number(host.priceAxisWidth) || 70;
      const target = this.chartAxisWidth == null
        ? natural
        : Math.round(Math.min(CHART_AXIS_MAX_WIDTH, Math.max(CHART_AXIS_MIN_WIDTH, this.chartAxisWidth)));
      if (target !== natural) {
        host.priceAxisWidth = target;
        host.layoutManager.setPriceAxisWidth(target);
        host.viewport.setPriceAxisWidth(target);
        host.panes.invalidate();
        host.viewport.setChartRect(host.panes.resolved().mainChartRect);
      }
      this.updateAxisResizerView(target);
      return target !== before;
    };
  }

  private applyChartAxisWidth(width?: number, persist = true): void {
    if (width !== undefined) {
      this.chartAxisWidth = Math.round(Math.min(CHART_AXIS_MAX_WIDTH, Math.max(CHART_AXIS_MIN_WIDTH, width)));
      if (persist) writeStorage(STORAGE.chartAxisWidth, String(this.chartAxisWidth));
    }
    const host = this.chart as unknown as ChartAxisInternals | null;
    if (host?.updateViewportAndRender) host.updateViewportAndRender(false);
    else { try { this.chart?.resize(); } catch { /* ignore */ } }
    this.updateAxisResizerView(this.currentChartAxisWidth());
  }

  private resetChartAxisWidth(): void {
    this.chartAxisWidth = null;
    try { localStorage.removeItem(STORAGE.chartAxisWidth); } catch { /* ignore */ }
    this.applyChartAxisWidth();
  }

  private bindChartAxisResizer(): void {
    const resizer = this.$('live-axis-resizer');
    resizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !this.chart) return;
      event.stopPropagation();
      this.axisPointerId = event.pointerId;
      this.axisStartX = event.clientX;
      this.axisStartWidth = this.currentChartAxisWidth();
      this.root.classList.add('live-axis-resizing');
      try { resizer.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      try { resizer.focus({ preventScroll: true }); } catch { /* ignore */ }
    });
    resizer.addEventListener('pointermove', (event) => {
      if (this.axisPointerId !== event.pointerId) return;
      const delta = event.clientX - this.axisStartX;
      // 分隔线是价格轴的左边缘：往左拖变宽，往右拖变窄
      this.applyChartAxisWidth(this.axisStartWidth - delta, false);
    });
    const finish = (event: PointerEvent) => {
      if (this.axisPointerId !== event.pointerId) return;
      this.axisPointerId = null;
      this.root.classList.remove('live-axis-resizing');
      if (this.chartAxisWidth != null) writeStorage(STORAGE.chartAxisWidth, String(this.chartAxisWidth));
      try { if (resizer.hasPointerCapture(event.pointerId)) resizer.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    };
    resizer.addEventListener('pointerup', finish);
    resizer.addEventListener('pointercancel', finish);
    resizer.addEventListener('lostpointercapture', (event) => {
      if (this.axisPointerId !== event.pointerId) return;
      this.axisPointerId = null;
      this.root.classList.remove('live-axis-resizing');
      if (this.chartAxisWidth != null) writeStorage(STORAGE.chartAxisWidth, String(this.chartAxisWidth));
    });
    resizer.addEventListener('dblclick', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.resetChartAxisWidth();
    });
    resizer.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      event.stopPropagation();
      let next = this.currentChartAxisWidth();
      if (event.key === 'Home') next = CHART_AXIS_MIN_WIDTH;
      else if (event.key === 'End') next = CHART_AXIS_MAX_WIDTH;
      else next += (event.key === 'ArrowLeft' ? 1 : -1) * (event.shiftKey ? CHART_AXIS_KEY_STEP * 2 : CHART_AXIS_KEY_STEP);
      this.applyChartAxisWidth(next);
    });
  }

  private selectTool(id: ToolId): void {
    if (!this.chart) return;
    const actual = id === 'select' ? 'select' : (TOOL_MAP[id] ? id : 'select');
    this.currentTool = actual;
    try {
      if (actual === 'select') this.chart.setDrawingTool(null);
      else {
        const type = resolveToolType(actual);
        if (type) this.chart.setDrawingTool(type);
      }
    } catch { /* ignore */ }
    this.updateToolButtons();
    try { (document.activeElement as HTMLElement | null)?.blur?.(); } catch { /* ignore */ }
  }

  private visibleSidebarIds(): string[] {
    if (!this.catalogLoaded) return [];
    if (this.searchQuery) {
      return [...this.symbols.values()]
        .filter((meta) => this.matches(meta, this.searchQuery))
        .sort((a, b) => this.compareSidebarRows(a, b))
        .map((meta) => meta.id);
    }
    if (this.activeTab === 'pinned') {
      const ids: string[] = [];
      for (const key of this.pinGroupOrder) {
        if (this.hiddenPinGroups.has(key)) continue; // 已隐藏的分组不参与键盘 ↑/↓
        for (const id of this.pinGroups[key]) if (this.symbols.has(id) && !ids.includes(id)) ids.push(id);
      }
      return ids;
    }
    const ids: string[] = [];
    for (const section of this.groupedAllSymbols()) {
      // 收起的分类不参与键盘 ↑/↓：只按当前看得见的行切换
      if (this.collapsedGroups.has(section.key)) continue;
      for (const meta of section.rows) ids.push(meta.id);
    }
    return ids;
  }

  private revealSidebarRow(id: string): void {
    const list = this.root.querySelector<HTMLElement>('#live-list');
    const row = list?.querySelector<HTMLElement>(`.live-row[data-row-id="${CSS.escape(id)}"]`);
    if (!list || !row) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    if (rowRect.top < listRect.top) list.scrollTop -= Math.ceil(listRect.top - rowRect.top) + 6;
    else if (rowRect.bottom > listRect.bottom) list.scrollTop += Math.ceil(rowRect.bottom - listRect.bottom) + 6;
  }

  private switchAdjacentSymbol(direction: -1 | 1): void {
    const ids = this.visibleSidebarIds();
    if (ids.length === 0) return;
    const index = ids.indexOf(this.activeId);
    const nextIndex = index < 0
      ? (direction > 0 ? 0 : ids.length - 1)
      : Math.min(ids.length - 1, Math.max(0, index + direction));
    const nextId = ids[nextIndex];
    if (!nextId || nextId === this.activeId) return;
    void this.switchSymbol(nextId);
    this.revealSidebarRow(nextId);
  }

  private onKeydown(event: KeyboardEvent): void {
    if (!this.root.isConnected) return;
    const target = event.target as HTMLElement | null;
    const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
    if (event.key === 'Escape') {
      if (this.quickPickerOpen) {
        event.preventDefault();
        event.stopPropagation();
        this.setQuickPickerOpen(false);
        return;
      }
      if (this.alertPanelOpen) {
        event.preventDefault();
        event.stopPropagation();
        this.setAlertPanelOpen(false);
        return;
      }
      if (this.privatePanelOpen) {
        event.preventDefault();
        event.stopPropagation();
        this.setPrivatePanelOpen(false);
        return;
      }
      // 以图表当前真实的画线工具为准（防止工具栏状态与引擎不同步时误把整个面板关掉）。
      // 画线中（包括文字/备注正在输入、只点了第一个锚点）按 Esc 一律先退出画线，面板保留。
      if (this.currentTool !== 'select' || !!this.chart?.getDrawingTool()) {
        event.preventDefault();
        event.stopPropagation();
        if (typing) { try { (target as HTMLElement).blur(); } catch { /* ignore */ } }
        this.selectTool('select');
        return;
      }
      if (typing) {
        (target as HTMLElement).blur();
        return;
      }
      // 实盘是主界面：普通状态下 Esc 不再关闭 / 退回复盘，只有左侧明确的「复盘」切换按钮才换界面。
      return;
    }
    if (typing) return;
    // 选中画线后按 Delete：删掉选中的图形（支持多选；Ctrl+Z / Ctrl+Y 可撤销重做）。
    if (isPlainDeleteKey(event)) {
      if (this.quickPickerOpen || this.alertPanelOpen || this.privatePanelOpen || this.hasOpenChartPopup()) return;
      if (this.deleteSelectedOnChart()) event.preventDefault();
      return;
    }
    // 画线 / 编辑画线的撤销与重做：Ctrl+Z 撤回，Ctrl+Y 或 Ctrl+Shift+Z 重做。
    // 本面板根节点是 aria-modal 对话框，TradeCanvas 自己的 document 级快捷键会跳过这里，所以由面板接管。
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.isComposing) {
      const key = event.key.toLowerCase();
      const code = event.code || '';
      const isZ = key === 'z' || code === 'KeyZ';
      const isY = key === 'y' || code === 'KeyY';
      if (isZ || isY) {
        const active = document.activeElement as HTMLElement | null;
        const dialog = active && active !== document.body ? active.closest('[role="dialog"], [role="menu"], [aria-modal="true"]') : null;
        // 焦点在库自带的设置弹窗 / 菜单里（不是本面板根节点）时不抢键
        if (!dialog || dialog === this.root) {
          event.preventDefault();
          event.stopPropagation();
          if (isY || event.shiftKey) this.redoDrawing();
          else this.undoDrawing();
          return;
        }
      }
    }
    const targetEl = target instanceof Element ? target : null;
    const onOwnControl = !!targetEl?.closest('#live-side-resizer, #live-price-resizer, #live-quickbar-grip, #live-axis-resizer');
    const plainArrow = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (plainArrow && (event.key === 'ArrowUp' || event.key === 'ArrowDown')
      && !this.quickPickerOpen && !this.privatePanelOpen && !this.alertPanelOpen && !onOwnControl) {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) this.switchAdjacentSymbol(event.key === 'ArrowUp' ? -1 : 1);
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey) {
      const key = event.key.toLowerCase();
      const tool = TOOL_HOTKEYS[key];
      if (tool) {
        event.preventDefault();
        event.stopPropagation();
        this.selectTool(tool);
      }
    }
  }

  /* ───────────── 品种目录与自选 ───────────── */

  private async loadCatalog(): Promise<void> {
    this.setLoading('正在读取 MT5 与币安品种…');
    this.$('live-list').innerHTML = '<div class="live-list-empty">正在连接行情源…</div>';
    this.$('live-source-status').textContent = '正在连接本机 MT5 与币安公开行情…';
    try {
      const data = await apiGet<LiveCatalogResponse>('/api/live/catalog');
      if (this.closed) return;
      // 白名单兜底：后端已经过滤；这里再筛一次，避免旧 worker 进程短暂返回已剔除的品种
      const incoming = (Array.isArray(data.symbols) ? data.symbols : []).filter((item) => item?.id && item.symbol && isLiveSymbolAllowed(item));
      if (incoming.length === 0) {
        const detail = Object.values(data.errors || {}).join('；') || '没有可用品种';
        throw new Error(detail);
      }
      this.symbols.clear();
      for (const item of incoming) {
        if (item?.id && item.symbol) this.symbols.set(item.id, item);
      }
      this.feed.setSymbols(incoming);
      this.catalogErrors = { ...(data.errors || {}) };
      this.sourceErrors = { ...this.catalogErrors };
      this.catalogLoaded = true;
      this.reconcilePinned();
      this.activeId = this.pickInitialActive();
      this.activeTf = this.pickInitialTf();
      writeStorage(STORAGE.active, this.activeId);
      writeStorage(STORAGE.timeframe, this.activeTf);
      this.$('live-pinned-count').textContent = String(this.pinned.length);
      this.$('live-all-count').textContent = String(this.symbols.size);
      this.renderSidebar();
      this.renderStatus();
      this.updateHeader();
      this.createWidget();
      this.startQuoteLoop();
      this.startVolumeRefreshLoop();
      void this.initPrivate();
      void this.initAlerts();
      // 某个行情源（尤其 MT5 终端偶尔掉线）这次没取到目录时，后台自动重试并合并回来，不用重开面板
      if (Object.keys(this.catalogErrors).length > 0) this.scheduleCatalogRetry(4000);
    } catch (error) {
      if (this.closed) return;
      const message = error instanceof Error ? error.message : String(error);
      this.showFatal(message);
    }
  }

  private showFatal(message: string): void {
    this.hideLoading();
    this.$('live-list').innerHTML = '';
    this.$('live-source-status').textContent = '行情源连接失败';
    const list = this.$('live-list');
    const box = document.createElement('div');
    box.className = 'live-list-empty live-fatal';
    box.innerHTML = `<div class="live-fatal-title">暂时连不上行情源</div><div class="live-fatal-msg">${esc(message)}</div><button type="button" class="live-retry" id="live-catalog-retry">重试连接</button>`;
    list.appendChild(box);
    box.querySelector('#live-catalog-retry')?.addEventListener('click', () => void this.loadCatalog());
  }

  private reconcilePinned(): void {
    let stored: unknown = null;
    try { stored = JSON.parse(readStorage(STORAGE.pinned) || 'null'); } catch { stored = null; }
    let groups: unknown = null;
    try { groups = JSON.parse(readStorage(STORAGE.pinGroups) || 'null'); } catch { groups = null; }
    let focus: string[] = [];
    let watch: string[] = [];
    const savedGroups = groups && typeof groups === 'object' ? groups as { focus?: unknown; watch?: unknown } : null;
    if (savedGroups && (Array.isArray(savedGroups.focus) || Array.isArray(savedGroups.watch))) {
      // 已有分组数据：直接读取两个分组，保持各自顺序
      focus = Array.isArray(savedGroups.focus) ? savedGroups.focus.map(String) : [];
      watch = Array.isArray(savedGroups.watch) ? savedGroups.watch.map(String) : [];
    } else {
      // 首次升级：旧的单列表自选全部归入「当前关注 · 波段交易区」，待观察区为空
      let raw = Array.isArray(stored) ? stored.map(String) : DEFAULT_PINNED.slice();
      // 旧版本在 MT5 目录暂时取不到时，会把 MT5 自选从本地存储里删掉。若发现本地自选一个 MT5 品种都没有，
      // 但当前 MT5 目录是正常的，就把默认的 MT5 自选补回最前面（用户自己加的币安自选保持原顺序在后）。
      const hasMt5Catalog = [...this.symbols.values()].some((meta) => meta.source === 'mt5');
      if (Array.isArray(stored) && raw.length > 0 && !raw.some((id) => id.startsWith('mt5:')) && hasMt5Catalog) {
        const restore = DEFAULT_PINNED.filter((id) => id.startsWith('mt5:') && this.symbols.has(id));
        raw = [...restore, ...raw];
      }
      focus = raw;
    }
    const seen = new Set<string>();
    // 某个行情源暂时不可用时（比如 MT5 正在重连），不要把它名下的自选品种从本地删掉；
    // 先原样保留，等目录恢复后这些自选会自动重新出现。
    const hasSourceErrors = Object.keys(this.catalogErrors).length > 0;
    const clean = (ids: string[]): string[] => ids.filter((id) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return this.symbols.has(id) || hasSourceErrors;
    });
    focus = clean(focus);
    watch = clean(watch);
    if (focus.length + watch.length === 0) {
      // 用户可能把自选删空了；保留空列表也允许，但默认至少给一个自选方便上手
      const fallback = DEFAULT_PINNED.find((id) => this.symbols.has(id));
      if (fallback) focus = [fallback];
    }
    this.pinGroups = { focus, watch };
    this.pinGroupOrder = this.loadPinGroupOrder();
    this.hiddenPinGroups = this.loadHiddenPinGroups();
    this.persistPinState();
  }

  private syncPinnedFromGroups(): void {
    this.pinned = [...this.pinGroups.focus, ...this.pinGroups.watch];
  }

  /** 同时写新的分组存储与旧的扁平列表（兼容旧逻辑/测试读取 pinned-v1） */
  private persistPinState(): void {
    this.syncPinnedFromGroups();
    writeStorage(STORAGE.pinned, JSON.stringify(this.pinned));
    writeStorage(STORAGE.pinGroups, JSON.stringify(this.pinGroups));
  }

  private loadHiddenPinGroups(): Set<PinGroupKey> {
    try {
      const raw: unknown = JSON.parse(readStorage(STORAGE.pinHidden) || '[]');
      if (Array.isArray(raw)) return new Set(raw.map(String).filter((key): key is PinGroupKey => key === 'focus' || key === 'watch'));
    } catch { /* ignore */ }
    return new Set();
  }

  private saveHiddenPinGroups(): void {
    writeStorage(STORAGE.pinHidden, JSON.stringify([...this.hiddenPinGroups]));
  }

  private loadPinGroupOrder(): PinGroupKey[] {
    try {
      const raw: unknown = JSON.parse(readStorage(STORAGE.pinGroupOrder) || 'null');
      if (Array.isArray(raw)) {
        const order = raw.filter((key): key is PinGroupKey => key === 'focus' || key === 'watch');
        for (const key of PIN_GROUP_ORDER_DEFAULT) if (!order.includes(key)) order.push(key);
        if (order.length === PIN_GROUP_ORDER_DEFAULT.length) return order;
      }
    } catch { /* ignore */ }
    return [...PIN_GROUP_ORDER_DEFAULT];
  }

  private savePinGroupOrder(): void {
    writeStorage(STORAGE.pinGroupOrder, JSON.stringify(this.pinGroupOrder));
  }

  /** 目录里有行情源缺失时，隔几秒自动重新拉一次目录并合并；全部到齐就停。 */
  private scheduleCatalogRetry(delay = 5000): void {
    if (this.closed) return;
    if (this.catalogRetryTimer != null) window.clearTimeout(this.catalogRetryTimer);
    this.catalogRetryTimer = window.setTimeout(() => {
      this.catalogRetryTimer = undefined;
      void this.refreshCatalog();
    }, delay);
  }

  private async refreshCatalog(): Promise<void> {
    if (this.closed || this.catalogRefreshing || !this.catalogLoaded) return;
    this.catalogRefreshing = true;
    let failed = false;
    try {
      const data = await apiGet<LiveCatalogResponse>('/api/live/catalog');
      if (this.closed) return;
      const incoming = (Array.isArray(data.symbols) ? data.symbols : []).filter((item) => item?.id && item.symbol && isLiveSymbolAllowed(item));
      if (incoming.length > 0) {
        this.symbols.clear();
        for (const item of incoming) this.symbols.set(item.id, item);
        this.feed.setSymbols(incoming);
        this.catalogErrors = { ...(data.errors || {}) };
        this.sourceErrors = { ...this.catalogErrors };
        this.reconcilePinned();
        this.$('live-pinned-count').textContent = String(this.pinned.length);
        this.$('live-all-count').textContent = String(this.symbols.size);
        this.renderSidebar();
        this.renderStatus();
        this.updateHeader();
      } else {
        this.catalogErrors = { ...(data.errors || {}) };
        this.sourceErrors = { ...this.catalogErrors };
        this.renderStatus();
      }
    } catch {
      failed = true; // 保留旧目录，过几秒再试
    } finally {
      this.catalogRefreshing = false;
      if (!this.closed && (failed || Object.keys(this.catalogErrors).length > 0)) this.scheduleCatalogRetry(5000);
    }
  }

  private pickInitialActive(): string {
    const saved = readStorage(STORAGE.active) || '';
    if (this.symbols.has(saved)) return saved;
    for (const id of this.pinned) if (this.symbols.has(id)) return id;
    return this.symbols.keys().next().value as string;
  }

  private pickInitialTf(): LiveTf {
    const saved = readStorage(STORAGE.timeframe) || '';
    return TF_VALUES.has(saved) ? (saved as LiveTf) : '15m';
  }

  private sourceLabel(meta: LiveSymbol): string {
    return meta.source === 'mt5' ? 'MT5' : '币安';
  }

  private displayCode(meta: LiveSymbol): string {
    if (meta.source === 'mt5' && meta.group === 'fx' && /^[A-Z]{6}$/.test(meta.symbol)) {
      return `${meta.symbol.slice(0, 3)}/${meta.symbol.slice(3)}`;
    }
    return meta.display || meta.symbol;
  }

  private friendlyName(meta: LiveSymbol): string {
    if (meta.source === 'binance') {
      const base = meta.symbol.endsWith('USDT') ? meta.symbol.slice(0, -4) : meta.symbol;
      return FRIENDLY_NAMES[base] ? `${FRIENDLY_NAMES[base]} 永续` : `${base}/USDT 永续`;
    }
    if (FRIENDLY_NAMES[meta.symbol]) return FRIENDLY_NAMES[meta.symbol];
    if (meta.group === 'fx' && /^[A-Z]{6}$/.test(meta.symbol)) {
      const base = meta.symbol.slice(0, 3); const quote = meta.symbol.slice(3);
      return `${base} / ${quote}`;
    }
    return meta.description || meta.symbol;
  }

  private formatPrice(value: number | null | undefined, digits: number): string {
    if (value == null || !Number.isFinite(value)) return '—';
    const d = Math.max(0, Math.min(8, digits || 2));
    return value.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }

  private formatChange(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value)) return '—';
    const sign = value > 0 ? '+' : '';
    return `${sign}${value.toFixed(2)}%`;
  }

  /** 成交额/成交量缩写：1.23B、456.7M、8.9K；用于列表里显示大概的量。 */
  private formatVolume(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value) || value <= 0) return '—';
    if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
    if (value >= 1e8) return `${(value / 1e6).toFixed(0)}M`;
    if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
    if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
    return value.toFixed(0);
  }

  /** 某个品种最新的成交额数据：优先用报价轮询带回的新值，其次用目录里的快照。 */
  private volumeFor(id: string): { quoteVolume: number | null; volume: number | null; volumeAt: number | null } | null {
    const meta = this.symbols.get(id);
    if (!meta || meta.source !== 'binance') return null;
    const quote = this.quotes.get(id);
    const fromQuote = quote?.quoteVolume != null && Number.isFinite(quote.quoteVolume);
    const fromMeta = meta.quoteVolume != null && Number.isFinite(meta.quoteVolume);
    if (!fromQuote && !fromMeta) return null;
    const useQuote = fromQuote && (!fromMeta || (quote?.volumeAt ?? 0) >= (meta.volumeAt ?? 0));
    return {
      quoteVolume: useQuote ? quote!.quoteVolume! : meta.quoteVolume!,
      volume: (useQuote ? quote?.volume : meta.volume) ?? null,
      volumeAt: (useQuote ? quote?.volumeAt : meta.volumeAt) ?? null,
    };
  }

  private changeClass(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value) || Math.abs(value) < 1e-9) return 'flat';
    return value > 0 ? 'up' : 'down';
  }

  private quoteFor(id: string): LiveQuote | null {
    const quote = this.quotes.get(id);
    if (quote) return quote;
    const meta = this.symbols.get(id);
    if (meta && meta.price != null) {
      return { id, symbol: meta.symbol, price: meta.price, changePct: meta.changePct ?? null };
    }
    return null;
  }

  private rowHtml(meta: LiveSymbol): string {
    const quote = this.quoteFor(meta.id);
    const pinned = this.pinned.includes(meta.id);
    const active = meta.id === this.activeId;
    const digits = meta.digits || 2;
    const price = this.formatPrice(quote?.price, digits);
    const change = this.formatChange(quote?.changePct);
    const cls = this.changeClass(quote?.changePct);
    // 币安品种在名称下方显示「24h 成交额」（USDT 计价）；MT5 品种没有统一成交额口径，保持原样。
    const vol = this.volumeFor(meta.id);
    const volText = this.formatVolume(vol?.quoteVolume);
    const subLine = meta.source === 'binance'
      ? `<span class="live-row-vol" data-quote-id="${esc(meta.id)}" data-quote-field="volume" title="币安 24 小时成交额（USDT 计价），约 ${esc(volText)}${vol?.volume != null ? `；24h 成交量 ${esc(this.formatVolume(vol.volume))} ${esc(meta.symbol.endsWith('USDT') ? meta.symbol.slice(0, -4) : meta.symbol)}` : ''}">24h额 ${esc(volText)}</span>`
      : '';
    // 自选列表（非搜索状态）里，每行左侧有拖动柄：按住可上下拖动排序，也可拖到另一个分组
    const draggable = this.activeTab === 'pinned' && !this.searchQuery;
    const dragHandle = draggable
      ? `<span class="live-drag-handle" data-drag-handle="${esc(meta.id)}" title="按住拖动排序；可拖到另一个分组" aria-label="拖动 ${esc(meta.symbol)}">⋮⋮</span>`
      : '';
    const badge = symbolBadgeFor(meta.symbol, meta.group);
    const iconHtml = badge.url
      ? `<span class="live-sym-icon" data-letter="${esc(badge.letter)}" aria-hidden="true"><img src="${esc(badge.url)}" alt="" decoding="async" onerror="this.remove();this.parentElement.classList.add('fallback')" /></span>`
      : `<span class="live-sym-icon fallback tint-${esc(badge.tint)}" data-letter="${esc(badge.letter)}" aria-hidden="true"></span>`;
    return `<div class="live-row${active ? ' active' : ''}${draggable ? ' live-row-draggable' : ''}" data-row-id="${esc(meta.id)}">
      ${dragHandle}
      <button type="button" class="live-row-main" data-live-action="open" data-id="${esc(meta.id)}" title="打开 ${esc(meta.symbol)}">
        ${iconHtml}
        <span class="live-row-text">
          <span class="live-row-code">${esc(this.displayCode(meta))}</span>
          ${subLine || `<span class="live-row-sub">${esc(this.sourceLabel(meta))} · ${esc(this.friendlyName(meta))}</span>`}
        </span>
      </button>
      <span class="live-row-nums">
        <span class="live-row-price" data-quote-id="${esc(meta.id)}" data-quote-field="price">${esc(price)}</span>
        <span class="live-row-chg ${cls}" data-quote-id="${esc(meta.id)}" data-quote-field="change">${esc(change)}</span>
      </span>
      <span class="live-row-actions">
        <button type="button" class="live-star${pinned ? ' on' : ''}" data-live-action="pin" data-id="${esc(meta.id)}" title="${pinned ? '从自选中移除' : '加入自选，实时看价'}" aria-label="${pinned ? '从自选中移除' : '加入自选'}" aria-pressed="${pinned}">${pinned ? '★' : '☆'}</button>
      </span>
    </div>`;
  }

  private matches(meta: LiveSymbol, query: string): boolean {
    if (!query) return true;
    const hay = `${meta.symbol} ${meta.display} ${meta.description || ''} ${this.friendlyName(meta)} ${this.displayCode(meta)}`.toLowerCase();
    return query.split(/\s+/).every((part) => hay.includes(part));
  }

  /* ───────────── 「全部品种」分类折叠（规则见 live-categories.ts） ───────────── */

  private loadCollapsedGroups(): Set<string> {
    const known = new Set(LIVE_CATEGORIES.map((item) => item.key));
    try {
      const raw: unknown = JSON.parse(readStorage(STORAGE.collapsedGroups) || '[]');
      if (Array.isArray(raw)) return new Set(raw.map(String).filter((key) => known.has(key)));
    } catch { /* ignore */ }
    return new Set();
  }

  private saveCollapsedGroups(): void {
    writeStorage(STORAGE.collapsedGroups, JSON.stringify([...this.collapsedGroups]));
  }

  /**
   * 「全部品种」按分类分桶：分类顺序固定为 LIVE_CATEGORIES，桶内沿用原来的排序
   * （币安按 24h 成交额降序、MT5 保持目录原顺序）。每个品种只会落进一个桶。
   */
  private groupedAllSymbols(): Array<{ key: string; label: string; rows: LiveSymbol[] }> {
    const buckets = new Map<string, LiveSymbol[]>();
    for (const meta of this.symbols.values()) {
      const key = classifyLiveSymbol(meta);
      const bucket = buckets.get(key);
      if (bucket) bucket.push(meta);
      else buckets.set(key, [meta]);
    }
    const sections: Array<{ key: string; label: string; rows: LiveSymbol[] }> = [];
    for (const def of LIVE_CATEGORIES) {
      const rows = buckets.get(def.key);
      if (!rows || rows.length === 0) continue;
      rows.sort((a, b) => this.compareSidebarRows(a, b));
      sections.push({ key: def.key, label: def.label, rows });
      buckets.delete(def.key);
    }
    // 兜底：万一将来分类规则返回了表外的键，也不要把品种弄丢
    for (const [key, rows] of buckets) {
      rows.sort((a, b) => this.compareSidebarRows(a, b));
      sections.push({ key, label: liveCategoryLabel(key), rows });
    }
    return sections;
  }

  private groupHeadHtml(key: string, label: string, count: number, collapsed: boolean): string {
    return `<button type="button" class="live-group-title live-group-head" data-live-group="${esc(key)}" aria-expanded="${collapsed ? 'false' : 'true'}" title="${esc(label)} · ${count} 个品种（点击${collapsed ? '展开' : '收起'}）">
      <span class="live-group-caret" aria-hidden="true"><svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.25L6 7.75l3.5-3.5"/></svg></span>
      <span class="live-group-name">${esc(label)}</span>
      <span class="live-group-count">${count}</span>
    </button>`;
  }

  private focusGroupHead(key: string): void {
    try {
      this.root.querySelector<HTMLElement>(`.live-group-head[data-live-group="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
    } catch { /* ignore */ }
  }

  /** 收起 / 展开某一个分类，并马上记住。 */
  private toggleGroupCollapsed(key: string): void {
    if (this.collapsedGroups.has(key)) this.collapsedGroups.delete(key);
    else this.collapsedGroups.add(key);
    this.saveCollapsedGroups();
    this.renderSidebar();
    this.focusGroupHead(key);
  }

  private setGroupCollapsed(key: string, collapsed: boolean): void {
    if (collapsed === this.collapsedGroups.has(key)) return;
    if (collapsed) this.collapsedGroups.add(key);
    else this.collapsedGroups.delete(key);
    this.saveCollapsedGroups();
    this.renderSidebar();
    this.focusGroupHead(key);
  }

  private setAllGroupsCollapsed(collapsed: boolean): void {
    const keys = this.groupedAllSymbols().map((section) => section.key);
    this.collapsedGroups = collapsed ? new Set(keys) : new Set();
    this.saveCollapsedGroups();
    this.renderSidebar();
    // 全部收起后回到顶部，一眼看到全部分类；全部展开则保持当前滚动位置
    if (collapsed) this.$('live-list').scrollTop = 0;
  }

  /** 列表上方的「展开全部 / 收起全部」只在「全部品种」且没有搜索时出现，并按当前状态置灰。 */
  private updateFoldBar(): void {
    const bar = this.$('live-foldbar');
    const allView = this.catalogLoaded && !this.searchQuery && this.activeTab === 'all';
    bar.classList.toggle('live-hidden', !allView);
    if (!allView) return;
    const keys = this.groupedAllSymbols().map((section) => section.key);
    const collapsedCount = keys.filter((key) => this.collapsedGroups.has(key)).length;
    (this.$('live-cat-expand') as HTMLButtonElement).disabled = keys.length === 0 || collapsedCount === 0;
    (this.$('live-cat-collapse') as HTMLButtonElement).disabled = keys.length === 0 || collapsedCount === keys.length;
  }

  private renderSidebar(): void {
    const list = this.$('live-list');
    const query = this.searchQuery;
    if (!this.catalogLoaded) return;
    const scrollTop = list.scrollTop;
    if (query) {
      const rows = [...this.symbols.values()].filter((meta) => this.matches(meta, query));
      rows.sort((a, b) => this.compareSidebarRows(a, b));
      list.innerHTML = rows.length === 0
        ? `<div class="live-list-empty">没有找到“${esc(query)}”相关品种<br><span>试试 EURUSD、XAU、BTC、ETH、SOL 等代码</span></div>`
        : `<div class="live-group-title">搜索结果 · ${rows.length} 个品种（点 ☆ 加入自选）</div>${rows.map((meta) => this.rowHtml(meta)).join('')}`;
    } else if (this.activeTab === 'pinned') {
      // 自选分两个可隐藏/展开、可上下拖动调顺序的分组：当前关注 · 波段交易区 / 待观察区
      const defs = new Map(PIN_GROUP_DEFS.map((def) => [def.key, def]));
      list.innerHTML = this.pinGroupOrder.map((key) => {
        const def = defs.get(key)!;
        const ids = this.pinGroups[key];
        const metas = ids.map((id) => this.symbols.get(id)).filter((meta): meta is LiveSymbol => !!meta);
        const hidden = this.hiddenPinGroups.has(key);
        const head = `<button type="button" class="live-pin-group-head" data-pin-group="${key}" aria-expanded="${!hidden}" title="${esc(def.hint)}">`
          + `<span class="live-pin-group-drag-handle" data-pin-group-drag-handle="${key}" title="按住上下拖动分组顺序" aria-label="拖动 ${esc(def.label)} 分组">⋮⋮</span>`
          + `<span class="live-pin-caret">${hidden ? '▸' : '▾'}</span>`
          + `<span class="live-pin-label">${esc(def.label)}</span>`
          + `<span class="live-pin-count">${metas.length}</span>`
          + `<span class="live-pin-toggle">${hidden ? '展开' : '隐藏'}</span></button>`;
        const body = hidden ? '' : `<div class="live-pin-group-body" data-pin-group-body="${key}">${metas.length
          ? metas.map((meta) => this.rowHtml(meta)).join('')
      : '<div class="live-pin-empty" aria-hidden="true"></div>'}</div>`;
        return `<div class="live-pin-group${hidden ? ' is-hidden' : ''}" data-pin-group="${key}">${head}${body}</div>`;
      }).join('');
    } else {
      const sections: string[] = [];
      for (const section of this.groupedAllSymbols()) {
        const collapsed = this.collapsedGroups.has(section.key);
        sections.push(this.groupHeadHtml(section.key, section.label, section.rows.length, collapsed));
        // 收起的分类只保留标题和数量，不渲染品种行
        if (!collapsed) for (const meta of section.rows) sections.push(this.rowHtml(meta));
      }
      list.innerHTML = sections.join('') || '<div class="live-list-empty">暂无可用品种</div>';
    }
    list.scrollTop = scrollTop;
    this.updateFoldBar();
  }

  /** 币安合约：按 24h 成交额从高到低；其它来源保持原顺序。用于「全部品种」与搜索结果。 */
  private compareSidebarRows(a: LiveSymbol, b: LiveSymbol): number {
    if (a.source === 'binance' && b.source === 'binance') {
      const va = this.volumeFor(a.id)?.quoteVolume ?? 0;
      const vb = this.volumeFor(b.id)?.quoteVolume ?? 0;
      if (vb !== va) return vb - va;
    }
    return 0;
  }

  private togglePinned(id: string): void {
    if (!this.symbols.has(id)) return;
    const focusIndex = this.pinGroups.focus.indexOf(id);
    const watchIndex = this.pinGroups.watch.indexOf(id);
    if (focusIndex >= 0) this.pinGroups.focus.splice(focusIndex, 1);
    else if (watchIndex >= 0) this.pinGroups.watch.splice(watchIndex, 1);
    else {
      this.pinGroups.watch.push(id); // 新加入自选的品种先放「待观察区」，可拖到「当前关注」
      if (this.hiddenPinGroups.delete('watch')) this.saveHiddenPinGroups(); // 新加了品种，待观察区若被隐藏则自动展开
    }
    this.persistPinState();
    this.$('live-pinned-count').textContent = String(this.pinned.length);
    this.renderSidebar();
    void this.pollQuotesNow();
  }

  /** 收起/隐藏某个自选分组（只留标题栏，再点展开）；状态写入 localStorage */
  private togglePinGroupHidden(group: PinGroupKey): void {
    if (this.hiddenPinGroups.has(group)) this.hiddenPinGroups.delete(group);
    else this.hiddenPinGroups.add(group);
    this.saveHiddenPinGroups();
    this.renderSidebar();
  }

  /** 把品种移动到指定分组的指定位置（拖拽落点）；同组内移动自动修正删除后的下标 */
  private movePinnedTo(id: string, group: PinGroupKey, index: number): void {
    const from: PinGroupKey | null = this.pinGroups.focus.includes(id) ? 'focus' : this.pinGroups.watch.includes(id) ? 'watch' : null;
    if (!from) return;
    const oldIndex = this.pinGroups[from].indexOf(id);
    if (from === group && (index === oldIndex || index === oldIndex + 1)) return; // 原地放下
    this.pinGroups[from].splice(oldIndex, 1);
    let insert = index;
    if (from === group && insert > oldIndex) insert -= 1;
    insert = Math.max(0, Math.min(this.pinGroups[group].length, insert));
    this.pinGroups[group].splice(insert, 0, id);
    if (this.hiddenPinGroups.has(group)) {
      this.hiddenPinGroups.delete(group);
      this.saveHiddenPinGroups();
    }
    this.persistPinState();
    this.$('live-pinned-count').textContent = String(this.pinned.length);
    this.renderSidebar();
  }

  /* ───────────── 自选分组上下拖动排序（指针事件） ───────────── */

  private onPinGroupDragStart(event: PointerEvent): boolean {
    if (event.pointerType === 'mouse' && event.button !== 0) return false;
    if (this.activeTab !== 'pinned' || this.searchQuery) return false;
    const target = event.target as HTMLElement | null;
    const handle = target?.closest<HTMLElement>('[data-pin-group-drag-handle]');
    const head = handle?.closest<HTMLElement>('.live-pin-group-head[data-pin-group]');
    const key = head?.dataset.pinGroup === 'watch' ? 'watch' : head?.dataset.pinGroup === 'focus' ? 'focus' : null;
    if (!handle || !head || !key) return false;
    if (this.dragState) this.finishPinDrag(true);
    if (this.groupDragState) this.finishPinGroupDrag(true);
    event.preventDefault();
    event.stopPropagation();
    const rect = head.getBoundingClientRect();
    const ghost = head.cloneNode(true) as HTMLElement;
    ghost.classList.add('live-pin-group-drag-ghost');
    ghost.removeAttribute('data-pin-group-drag-handle');
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    this.root.appendChild(ghost);
    head.classList.add('dragging-source');
    this.groupDragState = {
      key, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, startLeft: rect.left, startTop: rect.top,
      ghost, sourceHead: head, target: null, indicatorHead: null,
    };
    try { handle.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
    return true;
  }

  private onPinGroupDragMove(event: PointerEvent): void {
    const d = this.groupDragState;
    if (!d || event.pointerId !== d.pointerId) return;
    event.preventDefault();
    d.ghost.style.left = `${d.startLeft + event.clientX - d.startX}px`;
    d.ghost.style.top = `${d.startTop + event.clientY - d.startY}px`;
    if (d.indicatorHead) { d.indicatorHead.classList.remove('group-drop-before', 'group-drop-after'); d.indicatorHead = null; }
    const under = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
    const head = under?.closest<HTMLElement>('.live-pin-group-head[data-pin-group]') || null;
    const key = head?.dataset.pinGroup === 'watch' ? 'watch' : head?.dataset.pinGroup === 'focus' ? 'focus' : null;
    if (!head || !key || key === d.key || !this.root.contains(head)) { d.target = null; return; }
    const rect = head.getBoundingClientRect();
    const after = event.clientY > rect.top + rect.height / 2;
    head.classList.add(after ? 'group-drop-after' : 'group-drop-before');
    d.indicatorHead = head;
    d.target = key;
  }

  private finishPinGroupDrag(cancelled: boolean): void {
    const d = this.groupDragState;
    if (!d) return;
    this.groupDragState = null;
    if (d.indicatorHead) d.indicatorHead.classList.remove('group-drop-before', 'group-drop-after');
    d.sourceHead.classList.remove('dragging-source');
    d.ghost.remove();
    if (cancelled || !d.target) return;
    const from = this.pinGroupOrder.indexOf(d.key);
    const to = this.pinGroupOrder.indexOf(d.target);
    if (from < 0 || to < 0 || from === to) return;
    this.pinGroupOrder.splice(from, 1);
    this.pinGroupOrder.splice(to, 0, d.key);
    this.savePinGroupOrder();
    this.renderSidebar();
  }

  private onPinGroupDragEnd(event: PointerEvent, cancelled: boolean): void {
    const d = this.groupDragState;
    if (!d || event.pointerId !== d.pointerId) return;
    this.finishPinGroupDrag(cancelled);
  }

  /* ───────────── 自选拖拽排序 / 跨分组拖动（指针事件） ───────────── */

  private onPinDragStart(event: PointerEvent): void {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (this.activeTab !== 'pinned' || this.searchQuery) return;
    const target = event.target as HTMLElement | null;
    const handle = target?.closest<HTMLElement>('.live-drag-handle');
    const row = handle?.closest<HTMLElement>('.live-row[data-row-id]');
    const id = row?.dataset.rowId || '';
    if (!handle || !row || !id || !this.symbols.has(id)) return;
    if (this.dragState) this.finishPinDrag(true);
    event.preventDefault();
    event.stopPropagation();
    const rect = row.getBoundingClientRect();
    const ghost = row.cloneNode(true) as HTMLElement;
    ghost.classList.add('live-drag-ghost');
    ghost.classList.remove('active', 'dragging-source', 'drop-before', 'drop-after');
    ghost.removeAttribute('data-row-id');
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    this.root.appendChild(ghost);
    row.classList.add('dragging-source');
    this.dragState = {
      id, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, startLeft: rect.left, startTop: rect.top,
      ghost, sourceRow: row, target: null, indicatorRow: null, indicatorGroup: null,
    };
    try { handle.setPointerCapture?.(event.pointerId); } catch { /* ignore */ }
  }

  private onPinDragMove(event: PointerEvent): void {
    const d = this.dragState;
    if (!d || event.pointerId !== d.pointerId) return;
    event.preventDefault();
    d.ghost.style.left = `${d.startLeft + event.clientX - d.startX}px`;
    d.ghost.style.top = `${d.startTop + event.clientY - d.startY}px`;
    this.updatePinDropTarget(event.clientX, event.clientY);
  }

  private updatePinDropTarget(x: number, y: number): void {
    const d = this.dragState;
    if (!d) return;
    if (d.indicatorRow) { d.indicatorRow.classList.remove('drop-before', 'drop-after'); d.indicatorRow = null; }
    if (d.indicatorGroup) { d.indicatorGroup.classList.remove('drop-target'); d.indicatorGroup = null; }
    const under = document.elementFromPoint(x, y) as HTMLElement | null;
    if (!under || !this.root.contains(under)) { d.target = null; return; }
    const groupEl = under.closest<HTMLElement>('.live-pin-group');
    if (!groupEl || !this.root.contains(groupEl)) { d.target = null; return; }
    const group: PinGroupKey = groupEl.dataset.pinGroup === 'watch' ? 'watch' : 'focus';
    const ids = this.pinGroups[group];
    const rowEl = under.closest<HTMLElement>('.live-row[data-row-id]');
    if (rowEl && groupEl.contains(rowEl)) {
      const rowId = rowEl.dataset.rowId || '';
      if (rowId === d.id) { d.target = { group, index: ids.indexOf(d.id) }; return; }
      const idx = ids.indexOf(rowId);
      if (idx >= 0) {
        const rect = rowEl.getBoundingClientRect();
        const after = y > rect.top + rect.height / 2;
        rowEl.classList.add(after ? 'drop-after' : 'drop-before');
        d.indicatorRow = rowEl;
        d.target = { group, index: idx + (after ? 1 : 0) };
        return;
      }
    }
    // 落在分组标题、空白区域或空分组提示上：放到该分组末尾
    groupEl.classList.add('drop-target');
    d.indicatorGroup = groupEl;
    d.target = { group, index: ids.length };
  }

  private finishPinDrag(cancelled: boolean): void {
    const d = this.dragState;
    if (!d) return;
    this.dragState = null;
    if (d.indicatorRow) d.indicatorRow.classList.remove('drop-before', 'drop-after');
    if (d.indicatorGroup) d.indicatorGroup.classList.remove('drop-target');
    d.sourceRow.classList.remove('dragging-source');
    d.ghost.remove();
    if (cancelled || !d.target) return;
    this.movePinnedTo(d.id, d.target.group, d.target.index);
  }

  private onPinDragEnd(event: PointerEvent, cancelled: boolean): void {
    const d = this.dragState;
    if (!d || event.pointerId !== d.pointerId) return;
    this.finishPinDrag(cancelled);
  }

  private renderStatus(): void {
    const counts = { mt5: 0, binance: 0 };
    for (const meta of this.symbols.values()) counts[meta.source] += 1;
    const errors = Object.entries(this.sourceErrors).map(([source, message]) => {
      const label = source === 'mt5' ? 'MT5' : source === 'binance' ? '币安' : '行情';
      return `${label}：${message}`;
    });
    const base = `已载入 MT5 ${counts.mt5} 个 · 币安 ${counts.binance} 个 · 自选实时刷新`;
    this.$('live-source-status').textContent = errors.length > 0 ? `${base}｜${errors.join('；')}` : base;
  }

  private updateRowQuotes(): void {
    for (const [id, quote] of this.quotes) {
      const meta = this.symbols.get(id);
      if (!meta) continue;
      const digits = meta.digits || 2;
      const price = this.formatPrice(quote.price, digits);
      const change = this.formatChange(quote.changePct);
      const cls = this.changeClass(quote.changePct);
      const vol = this.volumeFor(id);
      const volText = this.formatVolume(vol?.quoteVolume);
      this.root.querySelectorAll<HTMLElement>(`[data-quote-id="${CSS.escape(id)}"]`).forEach((el) => {
        if (el.dataset.quoteField === 'price') el.textContent = price;
        else if (el.dataset.quoteField === 'change') {
          el.textContent = change;
          el.classList.remove('up', 'down', 'flat');
          el.classList.add(cls);
        } else if (el.dataset.quoteField === 'volume') {
          el.textContent = `24h额 ${volText}`;
          if (vol) {
            const base = meta.symbol.endsWith('USDT') ? meta.symbol.slice(0, -4) : meta.symbol;
            el.title = `币安 24 小时成交额（USDT 计价），约 ${volText}${vol.volume != null ? `；24h 成交量 ${this.formatVolume(vol.volume)} ${base}` : ''}`;
          }
        }
      });
    }
  }

  private renderQuotes(): void {
    this.updateRowQuotes();
    this.updateHeader();
  }

  /**
   * 成交额刷新：目录里的 24h ticker 是打开面板那一刻的快照（worker 侧缓存 25 秒），
   * 全部品种列表不会每 1.4 秒重建（会打断滚动/点击），所以单独每 25 秒重新拉一次目录，
   * 只更新币安品种的成交额并重排「全部品种」/搜索结果；自选顺序保持用户手动排的。
   */
  private startVolumeRefreshLoop(): void {
    if (this.volumeRefreshTimer != null) window.clearTimeout(this.volumeRefreshTimer);
    const tick = async (): Promise<void> => {
      if (this.closed) return;
      await this.refreshVolumes();
      if (!this.closed) this.volumeRefreshTimer = window.setTimeout(() => void tick(), 25_000);
    };
    this.volumeRefreshTimer = window.setTimeout(() => void tick(), 25_000);
  }

  private async refreshVolumes(): Promise<void> {
    if (this.closed || this.volumeRefreshInFlight || !this.catalogLoaded) return;
    this.volumeRefreshInFlight = true;
    try {
      const data = await apiGet<LiveCatalogResponse>('/api/live/catalog');
      if (this.closed || !Array.isArray(data.symbols)) return;
      // 只有这份目录来自币安 worker 时才采用（MT5 挂了/币安报错时目录里没有币安品种或带 errors.binance）。
      if (data.errors && data.errors.binance) return;
      const binanceCount = data.symbols.filter((item) => item?.source === 'binance').length;
      if (binanceCount === 0) return;
      let changed = false;
      for (const item of data.symbols) {
        if (!item?.id || item.source !== 'binance') continue;
        const meta = this.symbols.get(item.id);
        if (!meta || meta.source !== 'binance') continue;
        if (item.quoteVolume != null && Number.isFinite(item.quoteVolume)) {
          if (meta.quoteVolume !== item.quoteVolume) {
            meta.quoteVolume = item.quoteVolume;
            meta.volume = item.volume ?? null;
            meta.volumeAt = item.volumeAt ?? null;
            changed = true;
          }
        }
        // 涨幅（按昨收算的当日涨跌）：不在自选/当前品种报价轮询里的行（全部品种、搜索结果）靠这次目录刷新跟着更新
        if (item.changePct != null && Number.isFinite(item.changePct) && meta.changePct !== item.changePct) {
          meta.changePct = item.changePct;
          changed = true;
        }
      }
      if (!changed) return;
      // 成交额变了：重排「全部品种」/搜索结果（renderSidebar 自己会保留滚动位置）；自选顺序不动。
      if (this.activeTab === 'all' || this.searchQuery) this.renderSidebar();
      else this.updateRowQuotes();
    } catch {
      // 静默失败：保留上一次的成交额，下一轮再试
    } finally {
      this.volumeRefreshInFlight = false;
    }
  }

  private startQuoteLoop(): void {
    const tick = async (): Promise<void> => {
      if (this.closed) return;
      await this.pollQuotesNow();
      if (!this.closed) this.quoteTimer = window.setTimeout(() => void tick(), 1400);
    };
    this.quoteTimer = window.setTimeout(() => void tick(), 300);
  }

  private async pollQuotesNow(): Promise<void> {
    if (this.closed || this.quoteInFlight || !this.catalogLoaded) return;
    const ids = Array.from(new Set([...this.pinned, this.activeId])).filter((id) => this.symbols.has(id));
    if (ids.length === 0) return;
    this.quoteInFlight = true;
    try {
      const data = await apiGet<{ quotes: LiveQuote[]; errors?: Record<string, string> }>(`/api/live/quotes?items=${encodeURIComponent(ids.join(','))}`);
      if (this.closed) return;
      for (const quote of data.quotes || []) {
        if (quote?.id) this.quotes.set(quote.id, quote);
      }
      const errors = data.errors || {};
      for (const source of ['mt5', 'binance'] as const) {
        if (errors[source]) {
          this.quoteFailures[source] = (this.quoteFailures[source] || 0) + 1;
          // 自选报价单次超时先不报错，连续两次（约 3 秒）才显示，避免终端短暂卡顿就出现红字
          if (this.quoteFailures[source] >= 2) this.sourceErrors[source] = errors[source];
        } else {
          this.quoteFailures[source] = 0;
          delete this.sourceErrors[source];
        }
      }
      this.lastQuoteAt = Date.now();
      this.renderStatus();
      this.renderQuotes();
    } catch (error) {
      if (!this.closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.sourceErrors._ = message;
        this.renderStatus();
      }
    } finally {
      this.quoteInFlight = false;
    }
  }

  private updateHeader(): void {
    if (!this.$('live-title')) return;
    const meta = this.symbols.get(this.activeId);
    if (!meta) return;
    const quote = this.quoteFor(this.activeId);
    const digits = meta.digits || 2;
    this.$('live-title').textContent = this.displayCode(meta);
    const badge = symbolBadgeFor(meta.symbol, meta.group);
    const titleIcon = this.$('live-title-icon');
    titleIcon.dataset.letter = badge.letter;
    titleIcon.className = `live-title-icon live-sym-icon${badge.url ? '' : ` fallback tint-${badge.tint}`}`;
    titleIcon.innerHTML = badge.url
      ? `<img src="${esc(badge.url)}" alt="" onerror="this.remove();this.parentElement.classList.add('fallback')" />`
      : '';
    this.$('live-source-tag').textContent = this.sourceLabel(meta);
    this.$('live-source-tag').className = `live-source-tag ${meta.source}`;
    const sessionTag = this.root.querySelector<HTMLElement>('#live-session-tag');
    if (sessionTag) sessionTag.classList.toggle('live-hidden', !isUsSessionOnly(this.activeId, meta));
    const priceEl = this.$('live-price');
    priceEl.textContent = this.formatPrice(quote?.price, digits);
    const changeEl = this.$('live-change');
    changeEl.textContent = this.formatChange(quote?.changePct);
    changeEl.className = `live-change ${this.changeClass(quote?.changePct)}`;
    // 图表左上角只留「品种名字 + 涨幅」的极简图例（库自带的 OHLCV 图例已关闭）
    const miniSym = this.root.querySelector<HTMLElement>('#live-mini-sym');
    if (miniSym) miniSym.textContent = this.displayCode(meta);
    const miniChg = this.root.querySelector<HTMLElement>('#live-mini-chg');
    if (miniChg) {
      miniChg.textContent = this.formatChange(quote?.changePct);
      miniChg.className = `live-mini-chg ${this.changeClass(quote?.changePct)}`;
    }
    const quoteTimeEl = this.$('live-quote-time');
    const ts = quote?.ts ?? null;
    const stale = meta.source === 'mt5' && ts != null && Date.now() - ts > 90_000;
    quoteTimeEl.textContent = stale ? '休市 / 无新价' : (this.lastQuoteAt ? `报价 ${new Date(this.lastQuoteAt).toLocaleTimeString('zh-CN', { hour12: false })}` : '');
    quoteTimeEl.classList.toggle('warn', stale || this.sourceErrors[meta.source] != null);
    const conn = this.$('live-conn');
    let state: 'ok' | 'warn' | 'err' = 'warn';
    let label = '连接中…';
    // 后端 worker 在 MT5 终端自己连不上券商时会给带这段说明的错误，界面把它与普通抖动区分开
    const mt5TerminalDown = meta.source === 'mt5' && /终端与券商|终端.*未连接|terminal.*(?:disconnected|not connected)/i.test(this.feedError);
    if (this.feedState === 'connected') {
      state = stale ? 'warn' : 'ok';
      label = stale ? '已连接 · 休市' : (meta.source === 'mt5' ? '实时 · 只读' : '实时 · 只读');
    } else if (this.feedState === 'reconnecting') {
      state = 'warn'; label = mt5TerminalDown ? '终端重连…' : '重连中…';
    } else if (this.feedState === 'disconnected' || this.feedState === 'error') {
      state = 'err'; label = mt5TerminalDown ? '终端掉线' : '连接中断';
    }
    conn.className = `live-conn ${state}`;
    const span = conn.querySelector('span');
    if (span) span.textContent = label;
    conn.title = this.feedError || label;
    this.root.querySelectorAll<HTMLButtonElement>('[data-live-tf]').forEach((btn) => btn.classList.toggle('active', btn.dataset.liveTf === this.activeTf));
  }

  /** 显示 / 隐藏下方成交量副图，并记住偏好。 */
  private setVolumeVisible(visible: boolean): void {
    this.volumeVisible = visible;
    writeStorage(STORAGE.volumeVisible, visible ? '1' : '0');
    try { this.chart?.setVolumeVisible(visible); } catch { /* ignore */ }
    this.updateHeader();
    this.scheduleReviewContext(100);
  }

  /** 黑白 K 线（模仿 TradingView 空心蜡烛）：纯白背景、空心白阳线带黑色细边、实心黑阴线；
   *  坐标轴/网格/成交量条用 TV 浅色主题的克制灰阶，持久保存。 */
  private applyMonochromeStyle(): void {
    const chart = this.chart;
    if (!chart) return;
    this.root.classList.toggle('live-mono', this.monochrome);
    const white = '#ffffff';
    const ink = '#131722';
    try {
      if (this.monochrome) {
        chart.applyOverrides({
          // 阳线空心：实体白色、影线黑色；阴线实心墨黑（边框由描边插件按设备像素补齐）
          'series.candlestick.upColor': white,
          'series.candlestick.downColor': ink,
          'series.candlestick.wickUpColor': '#000000',
          'series.candlestick.wickDownColor': '#131722',
          'background.color': '#ffffff',
          'panes.background': '#ffffff',
          'panes.separatorColor': '#e0e3eb',
          'grid.horizontal.color': '#f0f3fa',
          'grid.vertical.color': '#f0f3fa',
          'crosshair.horizontal.color': '#9598a1',
          'crosshair.vertical.color': '#9598a1',
          'crosshair.labelBackground': '#131722',
          'crosshair.labelTextColor': '#ffffff',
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
          'lastPrice.labelTextColor': '#ffffff',
          'volume.upColor': '#c9cdd6',
          'volume.downColor': '#dfe3eb',
        }, { layer: 'host' });
        chart.requestRender();
      } else {
        // 先撤掉黑白模式的全部 host 覆盖，恢复库自带配色（K 线仍用原来的绿涨红跌/彩色，不改蜡烛颜色）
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
        // 浅色主题：只把米色画布/网格/轴线换成纯白背景 + 中性冷灰线条，K 线颜色保持库自带原色
        if (this.theme === 'light') applyPureWhiteChartStyle(chart, true);
        chart.requestRender();
      }
    } catch { /* ignore */ }
  }

  private toggleMonochrome(): void {
    this.monochrome = !this.monochrome;
    writeStorage(STORAGE.monochrome, this.monochrome ? '1' : '0');
    this.applyMonochromeStyle();
    try { this.chart?.requestRender(); } catch { /* ignore */ }
    this.updateHeader();
    this.scheduleReviewContext(120);
  }

  /** 右键菜单开关「每4根计数」：只影响只读覆盖层，不修改用户画线。 */
  private toggleFourBarCount(): void {
    this.fourBarCountVisible = !this.fourBarCountVisible;
    writeStorage(STORAGE.fourBarCount, this.fourBarCountVisible ? '1' : '0');
    try { this.chart?.requestRender(); } catch { /* ignore */ }
    this.scheduleReviewContext(100);
  }

  /* ───────────── 图表与实时订阅 ───────────── */

  /** 收集当前图表的只读上下文：品种/周期/图表内真实K线/画线/可见范围/干净图表快照。 */
  private buildReviewContext(captureImage = true): Record<string, unknown> | null {
    if (this.closed || !this.chart || !this.activeId || this.chartOwnerId !== this.activeId || this.chartOwnerTf !== this.activeTf) return null;
    const chart = this.chart;
    const meta = this.symbols.get(this.activeId);
    let bars: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> = [];
    let drawings: DrawingState[] = [];
    let visibleRange: { from: number; to: number } | null = null;
    let indicators: Array<{ id: string; instanceId: string; visible: boolean }> = [];
    let chartImageDataUrl = '';
    try {
      bars = chart.getData().map((b) => ({
        time: Math.round(Number(b.time)), open: Number(b.open), high: Number(b.high),
        low: Number(b.low), close: Number(b.close), volume: Number(b.volume || 0),
      })).filter((b) => Number.isFinite(b.time) && [b.open, b.high, b.low, b.close].every(Number.isFinite));
    } catch { /* ignore */ }
    try { drawings = chart.getDrawings(); } catch { /* ignore */ }
    try { visibleRange = chart.getVisibleTimeRange(); } catch { /* ignore */ }
    try {
      const raw = chart.getActiveIndicators() as unknown as Array<{ id?: string; instanceId?: string; visible?: boolean }>;
      indicators = (raw || []).map((x) => ({ id: String(x.id || ''), instanceId: String(x.instanceId || ''), visible: x.visible !== false }));
    } catch { /* ignore */ }
    if (captureImage) {
      try {
        const url = chart.screenshotDataURL({ type: 'png', pixelRatio: 1.25, width: 1600, height: 900, theme: this.theme as never });
        if (typeof url === 'string' && url.startsWith('data:image/png;base64,') && url.length <= 24 * 1024 * 1024) chartImageDataUrl = url;
      } catch { /* screenshot 失败不影响结构化数据 */ }
    }
    const rawId = String(this.activeId || '');
    const cut = rawId.indexOf(':');
    return {
      version: 1,
      view: 'live',
      ownerId: this.reviewContextOwnerId,
      activeId: rawId,
      source: meta?.source || (cut > 0 ? rawId.slice(0, cut) : ''),
      symbol: meta?.symbol || (cut > 0 ? rawId.slice(cut + 1) : rawId),
      display: meta?.display || meta?.description || rawId,
      digits: Number(meta?.digits || 2),
      timeframe: this.activeTf,
      theme: this.theme,
      monochrome: this.monochrome,
      fourBarCountVisible: this.fourBarCountVisible,
      visibleRange,
      bars,
      drawings,
      indicators,
      chartImageDataUrl,
      capturedAt: Date.now(),
      pageUrl: typeof location !== 'undefined' ? location.href : '',
    };
  }

  /** 每次发布带截图以防后端被关闭/重启时短暂丢状态；数据只进复盘台本机内存。 */
  private async publishReviewContext(): Promise<void> {
    if (this.closed) return;
    if (this.reviewContextInFlight) { this.reviewContextDirty = true; return; }
    const payload = this.buildReviewContext(true);
    if (!payload || !Array.isArray(payload.bars) || (payload.bars as unknown[]).length === 0) return;
    this.reviewContextDirty = false;
    this.reviewContextInFlight = true;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this.reviewContextAbort = ctrl;
    const abortTimer = ctrl ? window.setTimeout(() => ctrl.abort(), 5000) : undefined;
    try {
      await fetch('/api/review-context/publish', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        signal: ctrl?.signal,
      });
    } catch { /* 上下文发布失败不能影响实时看盘 */ } finally {
      if (abortTimer != null) window.clearTimeout(abortTimer);
      this.reviewContextAbort = null;
      this.reviewContextInFlight = false;
      if (this.closed) this.clearReviewContext();
      else if (this.reviewContextDirty) this.scheduleReviewContext(60);
    }
  }

  private clearReviewContext(): void {
    try {
      void fetch('/api/review-context/clear', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ownerId: this.reviewContextOwnerId }), keepalive: true,
      }).catch(() => undefined);
    } catch { /* ignore */ }
  }

  private scheduleReviewContext(delay = 180): void {
    if (this.closed) return;
    this.reviewContextDirty = true;
    if (this.reviewContextDebounce != null) window.clearTimeout(this.reviewContextDebounce);
    this.reviewContextDebounce = window.setTimeout(() => {
      this.reviewContextDebounce = undefined;
      void this.publishReviewContext();
    }, delay);
  }

  private createWidget(): void {
    const host = this.$('live-chart-host');
    const options: ChartWidgetOptions = {
      symbol: this.activeId,
      timeframe: this.activeTf as TimeFrame,
      locale: 'zh',
      theme: this.theme,
      feed: this.feed,
      historyLimit: 1500,
      symbols: [...this.symbols.keys()],
      timeframes: TF_LIST.map((item) => item.id) as TimeFrame[],
      customTimeframes: false,
      chartTypes: ['candlestick'],
      persistSettings: { key: 'trade-review-desk:live:chart-settings' },
      toolbar: false,
      features: {
        toolbar: false,
        sidebar: false,
        statusBar: false,
        dock: false,
        alerts: false,
        objectTree: false,
        symbolInfo: false,
        symbolSearch: false,
        settings: false,
        indicatorSettings: false,
        drawingSettings: true,
        dataWindow: false,
        commandPalette: false,
        hotkeySheet: false,
        goToDate: false,
        // 仅供讲盘陪审团读取图表干净截图；不增加界面工具条。
        screenshot: true,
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
        replay: false,
        indicatorLegend: true,
        'indicatorLegend.values': true,
        'indicatorLegend.visibility': false,
        'indicatorLegend.settings': false,
        'indicatorLegend.remove': false,
        'indicatorLegend.more': false,
        'indicatorLegend.alert': false,
        navigation: false,
        intervalTyping: false,
        symbolTyping: false,
        dragDropImport: false,
        favoritesBar: false,
        marks: false,
        hotkeys: true,
        'hotkeys.tools': false,
        'hotkeys.resetView': true,
        'hotkeys.save': false,
        'hotkeys.commandPalette': false,
        'hotkeys.symbolSearch': false,
        'hotkeys.goToDate': false,
        'hotkeys.help': false,
        'hotkeys.invertScale': false,
        'menu.chart': true,
        'menu.chart.order': false,
        'menu.chart.orderTicket': false,
        'menu.chart.alert': false,
        'menu.chart.goToDate': false,
        'menu.drawing.alert': false,
        'menu.drawing.order': false,
        'menu.drawing.group': false,
        'menu.drawing.lock': false,
      },
      chartOptions: {
        timeZone: 'Asia/Shanghai',
        numberLocale: 'en-US',
        features: {
          drawings: true,
          drawingTools: DRAWING_TOOL_IDS,
          drawingMagnet: true,
          drawingUndoRedo: true,
          // 只读实盘线：打开原生交易层只用于 setPositions / setOrders 画持仓线与挂单线；
          // 所有交互（拖动、平仓/撤单按钮、右键下单）在 onReady 里全部关掉，也没有执行适配器。
          trading: true,
          tradingContextMenu: false,
          indicators: true,
          indicatorIds: ['ema'],
          panning: true,
          zooming: true,
          crosshair: true,
          crosshairTooltip: 'hold',
          keyboard: true,
          priceAxis: true,
          timeAxis: true,
          grid: true,
          // 库自带的 OHLCV 图例（品种·周期·来源 O/H/L/C 涨跌额 成交量）太啰嗦：
          // 关掉它，改由图表左上角的极简图例只显示「品种名字 + 涨幅%」。
          legend: false,
          indicatorValueLabels: true,
          priceAxisAddButton: false,
        },
      },
      // 在图表 / 价格轴右键菜单末尾追加「在此价格设置警报」，价格由图表按鼠标位置换算。
      chartMenuItems: (context: ChartMenuItemsContext) => this.chartMenuAlertItems(context),
      onReady: (readyChart: Chart, readyWidget: ChartWidget) => {
        if (this.closed) return;
        this.chart = readyChart;
        this.widget = readyWidget;
        // 每 4 根基数一次（日内按日、小时按周、日线按年重置），作为只读价格区覆盖层。
        try {
          registerFourBarNumberOverlay(
            readyChart,
            () => this.activeTf,
            () => this.fourBarCountVisible,
            () => this.symbols.get(this.activeId)?.source === 'binance' ? 'continuous' : 'session',
          );
        } catch { /* ignore */ }
        registerRiskRewardRLabels(readyChart);
        registerMonochromeCandleOutline(
          readyChart,
          () => this.monochrome,
        );
        try { readyChart.setDrawingToolDefaults('riskReward', { rewardRatio: 2, showLabels: false }); } catch { /* ignore */ }
        this.installChartAxisWidthControl(readyChart);
        this.$('live-axis-resizer').classList.remove('live-hidden');
        this.updateAxisResizerView(this.currentChartAxisWidth());
        if (this.chartAxisWidth != null) window.setTimeout(() => { if (!this.closed) this.applyChartAxisWidth(); }, 0);
        try { readyWidget.setTheme(this.theme); } catch { /* ignore */ }
        try { readyChart.setTheme(this.theme); } catch { /* ignore */ }
        this.applyMonochromeStyle();
        try { readyChart.setVolumeVisible(this.volumeVisible); } catch { /* ignore */ }
        try { readyChart.setDrawingTool(null); } catch { /* ignore */ }
        try {
          const id = readyChart.addIndicator('ema', { period: 20, source: 'close' });
          if (id) this.emaId = id;
          if (this.emaId) readyChart.setIndicatorVisible(this.emaId, this.emaVisible);
        } catch { /* ignore */ }
        this.applyReadOnlyTradingLayer(readyChart);
        try {
          this.drawingDefaults?.dispose();
          this.drawingDefaults = new DrawingDefaultsKeeper(readyChart);
        } catch { /* ignore */ }
        this.bindChartEvents(readyChart);
        this.restoreDrawings(this.activeId);
        this.chartOwnerTf = this.activeTf;
        // 画线撤销/重做历史：以恢复后的画线为起点
        try {
          this.drawingHistory?.dispose();
          this.drawingHistory = new DrawingHistory(readyChart, {
            shouldRecord: () => !this.suppressSave,
            onRestore: () => {
              this.updateHint();
              this.scheduleSaveDrawings();
            },
          });
        } catch { /* ignore */ }
        this.updateHint();
        this.updateHeader();
        window.setTimeout(() => { if (!this.closed && this.feedState === '') this.updateHeader(); }, 150);
        // 图表就绪后立即发布一次上下文，并低频刷新（最新 K / 画线 / 截图）。
        this.scheduleReviewContext(100);
        if (this.reviewContextTimer != null) window.clearInterval(this.reviewContextTimer);
        this.reviewContextTimer = window.setInterval(() => { void this.publishReviewContext(); }, 2500);
      },
    };
    this.widget = new ChartWidget(host, options);
  }

  private bindChartEvents(c: Chart): void {
    const debouncedSave = () => this.scheduleSaveDrawings();
    try { c.on('dataUpdate', () => this.scheduleReviewContext(180)); } catch { /* ignore */ }
    try { c.on('visibleRangeChange', () => this.scheduleReviewContext(180)); } catch { /* ignore */ }
    try { c.on('indicatorChange', () => this.scheduleReviewContext(120)); } catch { /* ignore */ }
    try {
      c.on('drawingCreate', () => {
        this.scheduleSaveDrawings();
        if (this.currentTool === 'longPosition' || this.currentTool === 'shortPosition') {
          this.correctPositionDirection(this.currentTool === 'longPosition' ? 'long' : 'short');
        }
      });
    } catch { /* ignore */ }
    try { c.on('drawingUpdate', debouncedSave); } catch { /* ignore */ }
    try { c.on('drawingRemove', debouncedSave); } catch { /* ignore */ }
    try { c.on('drawingSelect', debouncedSave); } catch { /* ignore */ }
    try {
      c.on('drawingToolChange', (event) => {
        const raw = event as unknown as { payload?: { tool?: string | null }; tool?: string | null };
        const type = raw?.payload?.tool ?? raw?.tool ?? null;
        if (!type) {
          this.currentTool = 'select';
        } else {
          const currentAlias = this.currentTool === 'shortPosition' || this.currentTool === 'longPosition' ? this.currentTool : null;
          const mapped = toolIdForChartType(type);
          if (type === 'riskReward' && currentAlias) this.currentTool = currentAlias;
          else if (mapped) this.currentTool = mapped;
        }
        this.updateToolButtons();
      });
    } catch { /* ignore */ }
  }

  /** 多/空仓位共用原生 riskReward：按用户当前点的是「多头仓位」还是「空头仓位」，纠正止损方向并命名。 */
  private correctPositionDirection(kind: 'long' | 'short'): void {
    if (!this.chart) return;
    try {
      const drawings = this.chart.getDrawings();
      const latest = drawings[drawings.length - 1];
      if (!latest || latest.type !== 'riskReward') return;
      const [entry, second] = latest.anchors;
      if (!entry || !second) return;
      const isLongByPrice = second.price < entry.price;
      const wantLong = kind === 'long';
      const name = wantLong ? '多头仓位' : '空头仓位';
      if (isLongByPrice !== wantLong) {
        const dist = Math.max(Math.abs(entry.price - second.price), Math.abs(entry.price) * 0.001);
        const flippedStop = wantLong ? entry.price - dist : entry.price + dist;
        this.chart.updateDrawing(latest.id, {
          anchors: [{ ...entry }, { ...second, price: flippedStop }],
          name,
        });
      } else {
        this.chart.updateDrawing(latest.id, { name });
      }
    } catch { /* ignore */ }
  }

  private scheduleSaveDrawings(): void {
    if (this.suppressSave) return;
    this.scheduleReviewContext(180);
    if (this.saveTimer != null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.saveDrawingsNow(), 300);
  }

  private saveDrawingsNow(): void {
    if (this.saveTimer != null) { window.clearTimeout(this.saveTimer); this.saveTimer = undefined; }
    const owner = this.chartOwnerId;
    if (!this.chart || !owner || !this.catalogLoaded) return;
    try {
      const drawings = this.chart.getDrawings();
      const key = STORAGE.drawingsPrefix + owner;
      if (drawings.length === 0) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(drawings));
      this.updateHint();
    } catch { /* localStorage 满时不影响看盘 */ }
  }

  private restoreDrawings(id: string): void {
    if (!this.chart) return;
    let saved: unknown = null;
    try { saved = JSON.parse(readStorage(STORAGE.drawingsPrefix + id) || 'null'); } catch { saved = null; }
    const raw = Array.isArray(saved) ? (saved as DrawingState[]) : [];
    const migrated = migrateRiskRewardDrawings(raw, `live:${id}`);
    this.suppressSave = true;
    try {
      this.chart.setDrawings(migrated.drawings);
      if (migrated.changed) {
        try { localStorage.setItem(STORAGE.drawingsPrefix + id, JSON.stringify(migrated.drawings)); } catch { /* ignore */ }
      }
    } catch {
      try { this.chart.setDrawings([]); } catch { /* ignore */ }
    } finally {
      this.suppressSave = false;
    }
    this.chartOwnerId = id;
  }

  /**
   * 正在画一条还没画完的线（已经点了至少一个锚点）时，Ctrl+Z 先撤掉最后放下的那个点，
   * 而不是去撤销上一条已经完成的画线。这走的是库自己的创建器回退；拿不到就返回 false 走普通撤销。
   */
  private undoDraftPoint(): boolean {
    type DraftManager = {
      state?: string;
      creator?: { current?: unknown };
      onKeyDown?: (key: string, ctrl: boolean, shift: boolean) => boolean;
    };
    const dm = (this.chart as unknown as { drawingManager?: DraftManager } | null)?.drawingManager;
    if (!dm || dm.state !== 'creating' || !dm.creator?.current) return false;
    try { return dm.onKeyDown?.('z', true, false) === true; } catch { return false; }
  }

  private undoDrawing(): void {
    if (!this.chart) return;
    try {
      if (this.undoDraftPoint()) return;
      this.drawingHistory?.undo();
    } catch { /* ignore */ }
  }

  private redoDrawing(): void {
    if (!this.chart) return;
    try { this.drawingHistory?.redo(); } catch { /* ignore */ }
  }

  /**
   * 删除当前选中的画线（Delete 键）。先提交之前的修改、再删除、再提交，保证 Ctrl+Z 只恢复被删的图形。
   * 返回是否确实有选中的图形（有则调用方阻止 Delete 的默认行为）。
   */
  private deleteSelectedOnChart(): boolean {
    if (!this.chart) return false;
    try { this.drawingHistory?.commit(); } catch { /* ignore */ }
    const result = deleteSelectedDrawings(this.chart);
    if (result.selected === 0) return false;
    try { this.drawingHistory?.commit(); } catch { /* ignore */ }
    if (result.removed > 0) {
      // 立即落盘，避免刚删完就切品种/关窗口丢删除；updateHint 里同步条数
      this.saveDrawingsNow();
      this.updateHint();
    }
    return true;
  }

  /** 图表库自己的弹窗/右键菜单（画线样式设置、菜单等）打开时，不抢 Delete 键，避免删掉弹窗背后的图形。 */
  private hasOpenChartPopup(): boolean {
    try {
      const popups = this.root.querySelectorAll<HTMLElement>('.tcw-modal, .tcw-context-menu, .tcw-select-menu, .tcw-drawing-settings');
      for (const el of Array.from(popups)) {
        if (el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden') return true;
      }
    } catch { /* ignore */ }
    return false;
  }

  private ensureEma(): void {
    if (!this.chart) return;
    try {
      if (!this.emaId) {
        const id = this.chart.addIndicator('ema', { period: 20, source: 'close' });
        if (id) this.emaId = id;
      }
      if (this.emaId) {
        this.chart.updateIndicator(this.emaId, { period: 20, source: 'close' });
        this.chart.setIndicatorVisible(this.emaId, this.emaVisible);
      }
    } catch { /* ignore */ }
  }

  private toggleEma(): void {
    this.emaVisible = !this.emaVisible;
    this.ensureEma();
    this.updateHeader();
    this.scheduleReviewContext(100);
  }

  /* ───────────── 价格警报（后端常驻引擎 + 桌面通知 + 微信推送） ───────────── */

  /** 图表右键菜单里的「在此价格设置警报」：context.price 是鼠标所在位置的图表价格。 */
  private chartMenuAlertItems(context: ChartMenuItemsContext): WidgetMenuItem[] {
    const items: WidgetMenuItem[] = [{
      label: this.volumeVisible ? '隐藏成交量' : '显示成交量',
      checked: this.volumeVisible,
      onSelect: () => this.setVolumeVisible(!this.volumeVisible),
    }, {
      label: this.emaVisible ? '隐藏 EMA20' : '显示 EMA20',
      checked: this.emaVisible,
      onSelect: () => this.toggleEma(),
    }, {
      label: '每4根计数',
      checked: this.fourBarCountVisible,
      onSelect: () => this.toggleFourBarCount(),
    }, {
      label: this.monochrome ? '恢复彩色 K 线' : '切换黑白 K 线',
      checked: this.monochrome,
      onSelect: () => this.toggleMonochrome(),
    }, {
      label: '回到最新 K 线',
      onSelect: () => { try { this.chart?.scrollToEnd(); } catch { /* ignore */ } },
    }, {
      label: this.sideHidden ? '显示品种栏' : '隐藏品种栏',
      checked: !this.sideHidden,
      onSelect: () => this.togglePane('side'),
    }, {
      label: this.toolsHidden ? '显示画图工具条' : '隐藏画图工具条',
      checked: !this.toolsHidden,
      onSelect: () => this.togglePane('tools'),
    }];
    const raw = Number(context?.price);
    if (!Number.isFinite(raw) || raw <= 0) return items;
    const meta = this.symbols.get(this.activeId);
    if (!meta) return items;
    const digits = Math.max(0, Math.min(8, meta.digits ?? 2));
    const price = Number(raw.toFixed(digits));
    if (!Number.isFinite(price) || price <= 0) return items;
    items.push({
      label: `在此价格设置警报（${this.formatPrice(price, digits)}）`,
      onSelect: () => this.prefillAlertFromPrice(price),
    });
    return items;
  }

  /** 右键选定价格后：打开警报弹层，自动填好当前品种、方向和目标价，确认后即可添加。 */
  private prefillAlertFromPrice(price: number): void {
    if (this.closed) return;
    const meta = this.symbols.get(this.activeId);
    if (!meta || !Number.isFinite(price) || price <= 0) return;
    const digits = Math.max(0, Math.min(8, meta.digits ?? 2));
    this.setAlertPanelOpen(true);
    this.resetAlertForm();
    const select = this.root.querySelector<HTMLSelectElement>('#live-alert-symbol');
    if (select) {
      if (!Array.from(select.options).some((option) => option.value === this.activeId)) this.populateAlertSymbols(true);
      select.value = this.activeId;
    }
    const quotePrice = Number(this.quotes.get(this.activeId)?.price ?? meta.price);
    const current = Number.isFinite(quotePrice) && quotePrice > 0 ? quotePrice : null;
    const direction: AlertDirection = current != null && price < current ? 'below' : 'above';
    const directionSel = this.root.querySelector<HTMLSelectElement>('#live-alert-direction');
    if (directionSel) directionSel.value = direction;
    const priceInput = this.root.querySelector<HTMLInputElement>('#live-alert-price');
    if (priceInput) priceInput.value = String(price);
    const noteInput = this.root.querySelector<HTMLInputElement>('#live-alert-note');
    if (noteInput) noteInput.value = '';
    const mode = this.root.querySelector<HTMLElement>('#live-alert-form-mode');
    if (mode) mode.textContent = `· 右键位置 ${this.formatPrice(price, digits)}（${direction === 'above' ? '向上突破' : '向下跌破'}，可修改后添加）`;
    const errEl = this.root.querySelector<HTMLElement>('#live-alert-form-error');
    if (errEl) errEl.textContent = '';
    priceInput?.focus();
    priceInput?.select();
  }

  private bindAlerts(): void {
    this.$('live-alert-btn').addEventListener('click', (event) => {
      event.stopPropagation();
      this.setAlertPanelOpen(!this.alertPanelOpen);
    });
    this.$('live-alert-close').addEventListener('click', () => this.setAlertPanelOpen(false));
    const panel = this.$('live-alert-panel');
    panel.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const actionEl = target?.closest<HTMLElement>('[data-alert-action]');
      if (!actionEl) return;
      const ruleEl = actionEl.closest<HTMLElement>('[data-alert-id]');
      const id = ruleEl?.dataset.alertId || '';
      const action = actionEl.dataset.alertAction || '';
      if (id && action) void this.onAlertAction(action, id);
    });
    panel.addEventListener('submit', (event) => {
      const form = event.target as HTMLFormElement | null;
      if (form?.id === 'live-alert-form') {
        event.preventDefault();
        void this.saveAlertForm();
      } else if (form?.id === 'live-alert-push-form') {
        event.preventDefault();
        void this.savePush();
      }
    });
    this.$('live-alert-cancel-edit').addEventListener('click', () => this.resetAlertForm());
    this.$('live-alert-push-clear').addEventListener('click', () => void this.clearPush());
    this.$('live-alert-push-test').addEventListener('click', () => void this.testWechat());
    const providerSel = this.$('live-alert-push-provider') as HTMLSelectElement;
    providerSel.addEventListener('change', () => {
      this.alertPushProviderTouched = true;
      this.renderAlertChannels();
    });
    this.$('live-alert-test-desktop').addEventListener('click', () => void this.testDesktop());
    const symbolSel = this.$('live-alert-symbol') as HTMLSelectElement;
    symbolSel.addEventListener('change', () => {
      const meta = this.symbols.get(symbolSel.value);
      const quote = this.quotes.get(symbolSel.value);
      const priceInput = this.$('live-alert-price') as HTMLInputElement;
      if (quote?.price != null && Number.isFinite(quote.price)) priceInput.placeholder = this.formatPrice(quote.price, meta?.digits ?? 2);
      else priceInput.placeholder = '例如 3400.00';
    });
    const toast = this.$('live-alert-toast');
    toast.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.la-toast-close')) { this.hideAlertToast(); return; }
      const symbolId = this.alertToastSymbolId;
      this.hideAlertToast();
      if (symbolId && this.symbols.has(symbolId)) void this.switchSymbol(symbolId);
    });
    const onDocPointerDown = (event: PointerEvent) => {
      if (!this.alertPanelOpen) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('#live-alert-panel') || target.closest('#live-alert-btn') || target.closest('#live-alert-toast')) return;
      this.setAlertPanelOpen(false);
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    this.cleanup.push(() => document.removeEventListener('pointerdown', onDocPointerDown, true));
  }

  private async initAlerts(): Promise<void> {
    await this.refreshAlerts(true);
    if (!this.closed) this.startAlertLoop();
  }

  private startAlertLoop(): void {
    if (this.closed || this.alertTimer != null) return;
    const tick = async (): Promise<void> => {
      this.alertTimer = undefined;
      if (this.closed) return;
      await this.refreshAlerts();
      if (!this.closed) this.alertTimer = window.setTimeout(() => void tick(), 1200);
    };
    this.alertTimer = window.setTimeout(() => void tick(), 1200);
  }

  private stopAlertLoop(): void {
    if (this.alertTimer != null) {
      window.clearTimeout(this.alertTimer);
      this.alertTimer = undefined;
    }
  }

  private async refreshAlerts(force = false): Promise<void> {
    if (this.closed || (this.alertInFlight && !force)) return;
    this.alertInFlight = true;
    const seq = ++this.alertRefreshSeq;
    try {
      const data = await apiGet<AlertStatusResponse>('/api/alerts/status');
      // 强制刷新（保存/启停后）可能与定时轮询同时在途：只采用最后发出的那次响应，避免旧状态把新状态盖回去。
      if (this.closed || seq !== this.alertRefreshSeq) return;
      this.applyAlertStatus(data);
    } catch (error) {
      if (this.closed || seq !== this.alertRefreshSeq) return;
      const el = this.root.querySelector<HTMLElement>('#live-alert-engine');
      if (el) {
        el.textContent = `警报服务暂不可用：${error instanceof Error ? error.message : String(error)}`;
        el.classList.add('warn');
      }
    } finally {
      if (seq === this.alertRefreshSeq) this.alertInFlight = false;
    }
  }

  private applyAlertStatus(data: AlertStatusResponse): void {
    const newest = data.events?.[0]?.id || '';
    const first = !this.alertLoaded;
    this.alertRules = Array.isArray(data.rules) ? data.rules : [];
    this.alertEvents = Array.isArray(data.events) ? data.events : [];
    this.alertEngine = data.engine || null;
    this.alertChannels = data.channels || null;
    this.alertLoaded = true;
    if (first) {
      this.alertLastEventId = newest;
    } else if (newest && newest !== this.alertLastEventId) {
      this.alertLastEventId = newest;
      this.showAlertToast(this.alertEvents[0]);
    }
    this.renderAlertButton();
    this.renderAlertEngine();
    if (this.alertPanelOpen) {
      this.renderAlertRules();
      this.renderAlertEvents();
      this.renderAlertChannels();
    }
  }

  private setAlertPanelOpen(open: boolean): void {
    if (open && this.privatePanelOpen) this.setPrivatePanelOpen(false);
    this.alertPanelOpen = open;
    this.$('live-alert-panel').classList.toggle('live-hidden', !open);
    this.$('live-alert-btn').setAttribute('aria-expanded', String(open));
    if (open) {
      this.populateAlertSymbols(true);
      this.renderAlertEngine();
      this.renderAlertRules();
      this.renderAlertEvents();
      this.renderAlertChannels();
      void this.refreshAlerts(true);
    }
  }

  private populateAlertSymbols(preferActive: boolean): void {
    const select = this.$('live-alert-symbol') as HTMLSelectElement;
    if (!select) return;
    const previous = select.value;
    const ids = Array.from(new Set([this.activeId, ...this.pinned])).filter((id) => this.symbols.has(id));
    const editing = this.alertEditingId ? this.alertRules.find((rule) => rule.id === this.alertEditingId) : null;
    if (editing && !ids.includes(editing.symbolId)) ids.push(editing.symbolId);
    select.innerHTML = ids.map((id) => {
      const meta = this.symbols.get(id);
      const display = meta ? `${meta.display} · ${meta.symbol}` : (editing?.display || id);
      const sourceLabel = id.startsWith('mt5:') ? 'MT5' : '币安';
      return `<option value="${esc(id)}">${esc(display)}（${sourceLabel}）</option>`;
    }).join('');
    if (preferActive && !this.alertEditingId && ids.includes(this.activeId)) select.value = this.activeId;
    else if (editing) select.value = editing.symbolId;
    else if (ids.includes(previous)) select.value = previous;
    else if (ids.length > 0) select.value = ids[0];
    const meta = this.symbols.get(select.value);
    const quote = this.quotes.get(select.value);
    const priceInput = this.$('live-alert-price') as HTMLInputElement;
    if (quote?.price != null && Number.isFinite(quote.price)) priceInput.placeholder = this.formatPrice(quote.price, meta?.digits ?? 2);
    else priceInput.placeholder = '例如 3400.00';
  }

  private renderAlertButton(): void {
    const btn = this.root.querySelector<HTMLElement>('#live-alert-btn');
    const badge = this.root.querySelector<HTMLElement>('#live-alert-badge');
    if (!btn || !badge) return;
    const activeCount = this.alertRules.filter((rule) => rule.enabled).length;
    btn.classList.toggle('has-rules', activeCount > 0);
    badge.textContent = String(activeCount);
    badge.classList.toggle('live-hidden', activeCount === 0);
    const pushReady = !!this.alertChannels?.wechat?.configured;
    btn.title = activeCount > 0
      ? `价格警报：${activeCount} 条启用 · 桌面提醒${pushReady ? ' + 微信推送' : '（微信推送未配置）'} · 点此管理`
      : '价格警报：声音 + 右下角通知 + 微信推送 · 点此添加';
  }

  private renderAlertEngine(): void {
    const el = this.root.querySelector<HTMLElement>('#live-alert-engine');
    if (!el) return;
    const engine = this.alertEngine;
    if (!engine) { el.textContent = '正在读取警报状态…'; el.className = 'live-alert-engine'; return; }
    const active = this.alertRules.filter((rule) => rule.enabled).length;
    if (engine.storageError) {
      el.textContent = engine.storageError;
      el.className = 'live-alert-engine warn';
      return;
    }
    if (active === 0) {
      el.textContent = '后台引擎待命中 · 暂无启用的警报。添加后即使关闭实时看盘也会继续监控（复盘台窗口需保持运行）。';
      el.className = 'live-alert-engine';
      return;
    }
    const parts = [`后台监控中 · ${active} 条启用`];
    if (engine.lastSuccessAt) parts.push(`最近检查 ${new Date(engine.lastSuccessAt).toLocaleTimeString('zh-CN', { hour12: false })}`);
    if (engine.lastError) parts.push(`部分行情异常：${engine.lastError}`);
    el.textContent = parts.join(' · ');
    el.className = `live-alert-engine${engine.lastError ? ' warn' : ' live'}`;
  }

  private alertStateText(rule: AlertRule): string {
    switch (rule.state) {
      case 'armed': return '监控中';
      case 'triggered': return rule.enabled ? '已触发 · 等回落重设' : '已触发';
      case 'already': return '已越过 · 等回到另一侧';
      case 'stale': return '行情陈旧 / 休市';
      case 'error': return '行情异常';
      case 'disabled': return '已停用';
      default: return '等待行情';
    }
  }

  private renderAlertRules(): void {
    const box = this.root.querySelector<HTMLElement>('#live-alert-rules');
    if (!box) return;
    const count = this.root.querySelector<HTMLElement>('#live-alert-count');
    const active = this.alertRules.filter((rule) => rule.enabled).length;
    if (count) count.textContent = this.alertRules.length ? `启用 ${active} / 共 ${this.alertRules.length} 条` : '';
    if (this.alertRules.length === 0) {
      box.innerHTML = '<div class="la-empty">还没有警报。选好品种、方向和目标价，点上面的「添加警报」。</div>';
      return;
    }
    const pushReady = !!this.alertChannels?.wechat?.configured;
    box.innerHTML = this.alertRules.map((rule) => {
      const targetText = this.formatPrice(rule.price, rule.digits);
      const dirText = rule.direction === 'above' ? `上破 ${targetText}` : `下破 ${targetText}`;
      const liveText = rule.lastPrice != null ? `现价 ${this.formatPrice(rule.lastPrice, rule.digits)}` : '现价 —';
      const channels = [rule.desktop ? '桌面' : '', rule.push ? (pushReady ? '微信推送' : '微信推送(未配置)') : ''].filter(Boolean).join(' + ') || '仅记录';
      const triggered = rule.triggerCount > 0 ? ` · 已触发 ${rule.triggerCount} 次` : '';
      const error = (rule.state === 'error' || rule.state === 'stale') && rule.lastError ? `<div class="la-rule-err">${esc(rule.lastError)}</div>` : '';
      return `<div class="la-rule st-${esc(rule.state)}${rule.enabled ? '' : ' off'}" data-alert-id="${esc(rule.id)}">`
        + '<div class="la-rule-top">'
        + `<span class="la-rule-symbol">${esc(rule.display)}</span>`
        + `<span class="la-rule-dir ${rule.direction === 'above' ? 'up' : 'down'}">${esc(dirText)}</span>`
        + `<span class="la-rule-state st-${esc(rule.state)}">${esc(this.alertStateText(rule))}</span>`
        + '<span class="la-rule-spacer"></span>'
        + `<button type="button" data-alert-action="edit" title="编辑目标价 / 方向 / 备注">编辑</button>`
        + `<button type="button" data-alert-action="toggle">${rule.enabled ? '停用' : '启用'}</button>`
        + `<button type="button" data-alert-action="delete" class="danger">删除</button>`
        + '</div>'
        + `<div class="la-rule-sub"><span>${esc(liveText)}</span><span>${esc(channels)}</span><span>${esc((rule.once ? '只提醒一次' : '每次穿越都提醒') + triggered)}</span>${rule.note ? `<span class="la-rule-note">备注：${esc(rule.note)}</span>` : ''}</div>`
        + error
        + '</div>';
    }).join('');
  }

  private alertChannelText(channel: AlertChannelResult | undefined): string {
    if (!channel) return '未启用';
    switch (channel.status) {
      case 'pending': return '发送中…';
      case 'sent': return channel.skipped ? '已发送（测试模式）' : '已送达';
      case 'error': return `失败：${channel.error || '未知错误'}`;
      case 'skipped': return channel.error ? `未发送：${channel.error}` : '未发送';
      default: return '未启用';
    }
  }

  private renderAlertEvents(): void {
    const box = this.root.querySelector<HTMLElement>('#live-alert-events');
    if (!box) return;
    const count = this.root.querySelector<HTMLElement>('#live-alert-events-count');
    if (count) count.textContent = this.alertEvents.length ? `最近 ${this.alertEvents.length} 条` : '';
    if (this.alertEvents.length === 0) {
      box.innerHTML = '<div class="la-empty">还没有触发记录。</div>';
      return;
    }
    box.innerHTML = this.alertEvents.slice(0, 10).map((event) => {
      const desktop = this.alertChannelText(event.channels?.desktop);
      const wechat = this.alertChannelText(event.channels?.wechat);
      return `<div class="la-event"><div class="la-event-main">${esc(event.message)}</div>`
        + `<div class="la-event-meta"><span>桌面：${esc(desktop)}</span><span>微信：${esc(wechat)}</span></div></div>`;
    }).join('');
  }

  private renderAlertChannels(): void {
    const channels = this.alertChannels;
    const push = channels?.wechat;
    const stateEl = this.root.querySelector<HTMLElement>('#live-alert-push-state');
    const clearBtn = this.root.querySelector<HTMLElement>('#live-alert-push-clear');
    const input = this.root.querySelector<HTMLInputElement>('#live-alert-push-token');
    const providerSel = this.root.querySelector<HTMLSelectElement>('#live-alert-push-provider');
    const configured = !!push?.configured;
    const provider = this.alertPushProviderTouched
      ? (providerSel?.value || 'serverchan')
      : (configured && push?.provider ? push.provider : (providerSel?.value || 'serverchan'));
    if (providerSel && providerSel.value !== provider) providerSel.value = provider;
    const isServerChan = provider === 'serverchan';
    if (stateEl) {
      stateEl.textContent = configured ? `已配置 · ${push?.providerLabel || ''} · ${push?.masked || ''}` : '未配置';
      stateEl.className = configured ? 'ok' : '';
    }
    if (clearBtn) clearBtn.classList.toggle('live-hidden', !configured);
    const label = this.root.querySelector<HTMLElement>('#live-alert-push-token-label');
    if (label) label.textContent = isServerChan ? 'SendKey（含密钥，只保存在本机）' : 'Token（含密钥，只保存在本机）';
    if (input) {
      input.placeholder = configured && !this.alertPushProviderTouched
        ? `已保存（${push?.providerLabel || ''} ${push?.masked || ''}）；输入新的密钥可替换，不会回显原文`
        : (isServerChan ? '粘贴 SCT 开头的 SendKey' : '粘贴 PushPlus 的 Token（32 位左右）');
    }
    const desktopBtn = this.root.querySelector<HTMLButtonElement>('#live-alert-test-desktop');
    if (desktopBtn && channels && !channels.desktop.available && !desktopBtn.disabled) {
      desktopBtn.disabled = true;
      desktopBtn.title = '当前环境未启用 Windows 桌面通知';
    }
  }

  private resetAlertForm(): void {
    this.alertEditingId = null;
    const priceInput = this.root.querySelector<HTMLInputElement>('#live-alert-price');
    const noteInput = this.root.querySelector<HTMLInputElement>('#live-alert-note');
    const direction = this.root.querySelector<HTMLSelectElement>('#live-alert-direction');
    const once = this.root.querySelector<HTMLInputElement>('#live-alert-once');
    const desktop = this.root.querySelector<HTMLInputElement>('#live-alert-desktop');
    const push = this.root.querySelector<HTMLInputElement>('#live-alert-push');
    const errEl = this.root.querySelector<HTMLElement>('#live-alert-form-error');
    const mode = this.root.querySelector<HTMLElement>('#live-alert-form-mode');
    const submit = this.root.querySelector<HTMLButtonElement>('#live-alert-submit');
    const cancel = this.root.querySelector<HTMLElement>('#live-alert-cancel-edit');
    if (priceInput) priceInput.value = '';
    if (noteInput) noteInput.value = '';
    if (direction) direction.value = 'above';
    if (once) once.checked = true;
    if (desktop) desktop.checked = true;
    if (push) push.checked = true;
    if (errEl) errEl.textContent = '';
    if (mode) mode.textContent = '';
    if (submit) { submit.textContent = '添加警报'; submit.disabled = false; }
    cancel?.classList.add('live-hidden');
    this.populateAlertSymbols(true);
  }

  private startEditAlert(rule: AlertRule): void {
    this.alertEditingId = rule.id;
    this.populateAlertSymbols(false);
    const select = this.root.querySelector<HTMLSelectElement>('#live-alert-symbol');
    if (select) select.value = rule.symbolId;
    const direction = this.root.querySelector<HTMLSelectElement>('#live-alert-direction');
    if (direction) direction.value = rule.direction;
    const priceInput = this.root.querySelector<HTMLInputElement>('#live-alert-price');
    if (priceInput) priceInput.value = String(rule.price);
    const noteInput = this.root.querySelector<HTMLInputElement>('#live-alert-note');
    if (noteInput) noteInput.value = rule.note || '';
    const once = this.root.querySelector<HTMLInputElement>('#live-alert-once');
    if (once) once.checked = rule.once;
    const desktop = this.root.querySelector<HTMLInputElement>('#live-alert-desktop');
    if (desktop) desktop.checked = rule.desktop;
    const push = this.root.querySelector<HTMLInputElement>('#live-alert-push');
    if (push) push.checked = rule.push;
    const errEl = this.root.querySelector<HTMLElement>('#live-alert-form-error');
    if (errEl) errEl.textContent = '';
    const mode = this.root.querySelector<HTMLElement>('#live-alert-form-mode');
    if (mode) mode.textContent = `· 正在编辑 ${rule.display} ${rule.direction === 'above' ? '上破' : '下破'} ${this.formatPrice(rule.price, rule.digits)}`;
    const submit = this.root.querySelector<HTMLButtonElement>('#live-alert-submit');
    if (submit) { submit.textContent = '保存修改'; submit.disabled = false; }
    this.root.querySelector<HTMLElement>('#live-alert-cancel-edit')?.classList.remove('live-hidden');
    const panel = this.root.querySelector<HTMLElement>('#live-alert-panel');
    if (panel) panel.scrollTop = 0;
    priceInput?.focus();
    priceInput?.select();
  }

  private async saveAlertForm(): Promise<void> {
    if (this.alertFormBusy) return;
    const errEl = this.root.querySelector<HTMLElement>('#live-alert-form-error');
    if (errEl) errEl.textContent = '';
    const symbolId = this.root.querySelector<HTMLSelectElement>('#live-alert-symbol')?.value || '';
    const meta = this.symbols.get(symbolId);
    const direction = (this.root.querySelector<HTMLSelectElement>('#live-alert-direction')?.value === 'below' ? 'below' : 'above') as AlertDirection;
    const priceInput = this.root.querySelector<HTMLInputElement>('#live-alert-price');
    const priceRaw = priceInput?.value.trim() || '';
    const price = Number(priceRaw);
    if (!meta) { if (errEl) errEl.textContent = '请先选择要监控的品种。'; return; }
    if (!priceRaw || !Number.isFinite(price) || price <= 0) { if (errEl) errEl.textContent = '请输入大于 0 的目标价。'; priceInput?.focus(); return; }
    const payload = {
      symbolId,
      display: meta.display || meta.symbol,
      digits: meta.digits ?? 2,
      direction,
      price,
      note: this.root.querySelector<HTMLInputElement>('#live-alert-note')?.value.trim() || '',
      once: !!this.root.querySelector<HTMLInputElement>('#live-alert-once')?.checked,
      desktop: !!this.root.querySelector<HTMLInputElement>('#live-alert-desktop')?.checked,
      push: !!this.root.querySelector<HTMLInputElement>('#live-alert-push')?.checked,
    };
    this.alertFormBusy = true;
    const submit = this.root.querySelector<HTMLButtonElement>('#live-alert-submit');
    if (submit) { submit.disabled = true; submit.textContent = '保存中…'; }
    try {
      if (this.alertEditingId) await apiPost('/api/alerts/rules/update', { id: this.alertEditingId, ...payload });
      else await apiPost('/api/alerts/rules', payload);
      if (this.closed) return;
      this.resetAlertForm();
      await this.refreshAlerts(true);
    } catch (error) {
      if (errEl) errEl.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      this.alertFormBusy = false;
      if (submit) { submit.disabled = false; submit.textContent = this.alertEditingId ? '保存修改' : '添加警报'; }
    }
  }

  private async onAlertAction(action: string, id: string): Promise<void> {
    const rule = this.alertRules.find((item) => item.id === id);
    if (!rule) return;
    if (action === 'edit') { this.startEditAlert(rule); return; }
    try {
      if (action === 'toggle') {
        await apiPost('/api/alerts/rules/toggle', { id, enabled: !rule.enabled });
        if (this.alertEditingId === id) this.resetAlertForm();
      } else if (action === 'delete') {
        if (typeof window.confirm === 'function' && !window.confirm(`删除 ${rule.display} ${rule.direction === 'above' ? '上破' : '下破'} ${this.formatPrice(rule.price, rule.digits)} 这条价格警报？`)) return;
        await apiPost('/api/alerts/rules/delete', { id });
        if (this.alertEditingId === id) this.resetAlertForm();
      }
      if (!this.closed) await this.refreshAlerts(true);
    } catch (error) {
      const el = this.root.querySelector<HTMLElement>('#live-alert-engine');
      if (el) { el.textContent = `操作失败：${error instanceof Error ? error.message : String(error)}`; el.className = 'live-alert-engine warn'; }
    }
  }

  private setAlertResult(id: string, text: string, kind: 'ok' | 'error' | '' = ''): void {
    const el = this.root.querySelector<HTMLElement>(`#${id}`);
    if (!el) return;
    el.textContent = text;
    el.className = `la-test-result${kind ? ` ${kind}` : ''}`;
  }

  private async savePush(): Promise<void> {
    const input = this.root.querySelector<HTMLInputElement>('#live-alert-push-token');
    const errEl = this.root.querySelector<HTMLElement>('#live-alert-push-error');
    const btn = this.root.querySelector<HTMLButtonElement>('#live-alert-push-save');
    const providerSel = this.root.querySelector<HTMLSelectElement>('#live-alert-push-provider');
    if (errEl) errEl.textContent = '';
    this.setAlertResult('live-alert-push-msg', '');
    const provider = providerSel?.value === 'pushplus' ? 'pushplus' : 'serverchan';
    const token = input?.value.trim() || '';
    if (!token) {
      if (errEl) errEl.textContent = provider === 'serverchan' ? '请先粘贴 Server酱的 SendKey（SCT 开头）。' : '请先粘贴 PushPlus 的 Token。';
      input?.focus();
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    try {
      const res = await apiPost<{ ok: true; channels: AlertStatusResponse['channels'] }>('/api/alerts/channels', { provider, token });
      if (this.closed) return;
      if (input) input.value = '';
      this.alertPushProviderTouched = false;
      if (this.alertChannels) this.alertChannels.wechat = res.channels.wechat;
      this.setAlertResult('live-alert-push-msg', `已保存（${res.channels.wechat.providerLabel}）。现在可以点「发送测试」，手机微信收到即打通。`, 'ok');
      this.renderAlertChannels();
      this.renderAlertRules();
      void this.refreshAlerts(true);
    } catch (error) {
      if (errEl) errEl.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '保存'; }
    }
  }

  private async clearPush(): Promise<void> {
    if (typeof window.confirm === 'function' && !window.confirm('清除已保存的微信推送密钥？清除后警报将不再推送到手机。')) return;
    const errEl = this.root.querySelector<HTMLElement>('#live-alert-push-error');
    if (errEl) errEl.textContent = '';
    try {
      const res = await apiPost<{ ok: true; channels: AlertStatusResponse['channels'] }>('/api/alerts/channels/clear', {});
      if (this.closed) return;
      this.alertPushProviderTouched = false;
      if (this.alertChannels) this.alertChannels.wechat = res.channels.wechat;
      this.setAlertResult('live-alert-push-msg', '已清除本机保存的推送密钥。', '');
      this.renderAlertChannels();
      this.renderAlertRules();
      void this.refreshAlerts(true);
    } catch (error) {
      if (errEl) errEl.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  private async testWechat(): Promise<void> {
    const btn = this.root.querySelector<HTMLButtonElement>('#live-alert-push-test');
    if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
    this.setAlertResult('live-alert-push-msg', '');
    try {
      await apiPost('/api/alerts/test/wechat', {});
      if (this.closed) return;
      this.setAlertResult('live-alert-push-msg', '测试消息已发送，请查看微信里的服务号消息；手机应收到通知。', 'ok');
    } catch (error) {
      if (this.closed) return;
      this.setAlertResult('live-alert-push-msg', `发送失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '发送测试'; }
    }
  }

  private async testDesktop(): Promise<void> {
    const btn = this.root.querySelector<HTMLButtonElement>('#live-alert-test-desktop');
    if (btn) { btn.disabled = true; btn.textContent = '正在提醒…'; }
    this.setAlertResult('live-alert-desktop-msg', '');
    try {
      await apiPost('/api/alerts/test/desktop', {});
      if (this.closed) return;
      this.setAlertResult('live-alert-desktop-msg', '已发出测试提醒：请听提示音并看屏幕右下角。若没看到，请检查系统「勿扰 / 专注助手」与音量。', 'ok');
    } catch (error) {
      if (this.closed) return;
      this.setAlertResult('live-alert-desktop-msg', `测试失败：${error instanceof Error ? error.message : String(error)}`, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '测试桌面提醒'; }
    }
  }

  private showAlertToast(event: AlertEvent): void {
    const toast = this.root.querySelector<HTMLElement>('#live-alert-toast');
    if (!toast || !event) return;
    this.alertToastSymbolId = this.symbols.has(event.symbolId) ? event.symbolId : '';
    const canJump = !!this.alertToastSymbolId;
    const action = event.direction === 'above' ? '上破' : '下破';
    const time = new Date(event.triggeredAt).toLocaleTimeString('zh-CN', { hour12: false });
    toast.innerHTML = '<div class="la-toast-top"><span class="la-toast-kicker">价格警报</span><button type="button" class="la-toast-close" title="关闭提示" aria-label="关闭提示">×</button></div>'
      + `<div class="la-toast-main">${esc(event.display)} ${action} ${esc(this.formatPrice(event.target, event.digits))}</div>`
      + `<div class="la-toast-sub">现价 ${esc(this.formatPrice(event.price, event.digits))} · ${esc(time)}${event.note ? ` · ${esc(event.note)}` : ''}</div>`
      + (canJump ? '<div class="la-toast-foot">点击切换到该品种</div>' : '');
    toast.classList.remove('live-hidden');
    if (this.alertToastTimer != null) window.clearTimeout(this.alertToastTimer);
    this.alertToastTimer = window.setTimeout(() => this.hideAlertToast(), 15_000);
  }

  private hideAlertToast(): void {
    if (this.alertToastTimer != null) {
      window.clearTimeout(this.alertToastTimer);
      this.alertToastTimer = undefined;
    }
    this.alertToastSymbolId = '';
    this.root.querySelector<HTMLElement>('#live-alert-toast')?.classList.add('live-hidden');
  }

  /* ───────────── 币安实盘只读层（持仓线 / 挂单线） ───────────── */

  private bindPrivate(): void {
    this.$('live-private-btn').addEventListener('click', (event) => {
      event.stopPropagation();
      this.setPrivatePanelOpen(!this.privatePanelOpen);
    });
    this.$('live-private-close').addEventListener('click', () => this.setPrivatePanelOpen(false));
    const panel = this.$('live-private-panel');
    panel.addEventListener('click', (event) => {
      const target = event.target as HTMLElement | null;
      const actionEl = target?.closest<HTMLElement>('[data-private-action]');
      if (actionEl?.dataset.privateAction === 'clear') void this.clearPrivate();
    });
    panel.addEventListener('submit', (event) => {
      const form = (event.target as HTMLElement | null)?.closest<HTMLFormElement>('#live-private-form');
      if (!form) return;
      event.preventDefault();
      void this.savePrivate(form);
    });
    panel.addEventListener('change', (event) => {
      const input = event.target as HTMLInputElement | null;
      if (input?.id === 'live-private-overlay-toggle') this.setPrivateOverlay(input.checked);
    });
    const onDocPointerDown = (event: PointerEvent) => {
      if (!this.privatePanelOpen) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (target.closest('#live-private-panel') || target.closest('#live-private-btn')) return;
      this.setPrivatePanelOpen(false);
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    this.cleanup.push(() => document.removeEventListener('pointerdown', onDocPointerDown, true));
  }

  private async initPrivate(): Promise<void> {
    try {
      const status = await apiGet<PrivateStatusResponse>('/api/binance/private/status');
      if (this.closed) return;
      this.privateConfigured = !!status.configured;
      this.privateKeyMasked = status.apiKey || '';
    } catch (error) {
      if (this.closed) return;
      this.privateConfigured = false;
      this.privateError = error instanceof Error ? error.message : String(error);
    }
    if (this.privateConfigured && this.privateOverlayOn) {
      this.privateState = 'idle';
      this.startPrivateLoop();
      void this.pollPrivateNow();
    }
    this.renderPrivateButton();
    this.renderPrivateCard();
    if (this.privatePanelOpen) this.renderPrivatePanel();
  }

  private startPrivateLoop(): void {
    if (this.closed || this.privateTimer != null) return;
    const tick = async (): Promise<void> => {
      this.privateTimer = undefined;
      if (this.closed) return;
      await this.pollPrivateNow();
      if (this.closed) return;
      this.privateTimer = window.setTimeout(() => void tick(), 1000);
    };
    this.privateTimer = window.setTimeout(() => void tick(), 60);
  }

  private stopPrivateLoop(): void {
    if (this.privateTimer != null) {
      window.clearTimeout(this.privateTimer);
      this.privateTimer = undefined;
    }
  }

  private async pollPrivateNow(): Promise<void> {
    if (this.closed || this.privateInFlight) return;
    if (!this.privateConfigured || !this.privateOverlayOn) return;
    const meta = this.symbols.get(this.activeId);
    if (!meta || meta.source !== 'binance' || !this.chart) {
      if (this.privateState !== 'idle' || this.privateSnap) {
        this.privateState = 'idle';
        this.privateError = '';
        this.privateSnap = null;
        this.applyPrivateOverlay(null);
        this.renderPrivateButton();
        this.renderPrivateCard();
        this.updatePrivatePanelStatus();
      }
      return;
    }
    this.privateInFlight = true;
    const symbol = meta.symbol;
    if (!this.privateSnap && this.privateState !== 'stale' && this.privateState !== 'live') {
      this.privateState = 'connecting';
      this.renderPrivateButton();
      this.updatePrivatePanelStatus();
    }
    try {
      const snap = await apiGet<PrivateSnapshot>(`/api/binance/private/snapshot?symbol=${encodeURIComponent(symbol)}`);
      if (this.closed) return;
      const nowMeta = this.symbols.get(this.activeId);
      if (!nowMeta || nowMeta.source !== 'binance' || nowMeta.symbol !== symbol) return;
      this.privateSnap = snap;
      this.privateError = '';
      this.privateState = 'live';
      this.applyPrivateOverlay(snap);
    } catch (error) {
      if (this.closed) return;
      this.privateError = error instanceof Error ? error.message : String(error);
      const hasSnapshotForSymbol = !!this.privateSnap && this.privateSnap.symbol === symbol;
      this.privateState = hasSnapshotForSymbol ? 'stale' : 'error';
      if (!hasSnapshotForSymbol) this.applyPrivateOverlay(null);
    } finally {
      this.privateInFlight = false;
    }
    if (this.closed) return;
    this.renderPrivateButton();
    this.renderPrivateCard();
    this.updatePrivatePanelStatus();
  }

  /** 把只读实盘快照画到当前图表；只接受与当前品种一致的快照。 */
  private applyPrivateOverlay(snap: PrivateSnapshot | null): void {
    const c = this.chart;
    if (!c) return;
    const meta = this.symbols.get(this.activeId);
    try {
      if (snap && meta && meta.source === 'binance' && snap.symbol === meta.symbol) {
        c.setPositions(Array.isArray(snap.positions) ? snap.positions : []);
        c.setOrders(Array.isArray(snap.orders) ? snap.orders : []);
      } else {
        c.setPositions([]);
        c.setOrders([]);
      }
    } catch { /* 实盘线只是附加层，画不出来也不影响看盘 */ }
  }

  /** 打开原生交易层仅用于画线：禁用全部按钮、拖动与右键菜单，不留任何下单入口。 */
  private applyReadOnlyTradingLayer(c: Chart): void {
    try {
      c.setTradingConfig({
        lineButtons: { cancel: false, close: false, reverse: false, removeStops: false, trailStop: false, addStops: false },
        contextMenu: { enabled: false },
        fillMarks: false,
        positionLabel: (ctx: PrivateLabelCtx) => this.formatPrivatePositionLabel(ctx),
      });
      c.setTradingLocked(true);
      c.setTradingVisible(true);
    } catch { /* ignore */ }
  }

  private formatPrivatePositionLabel(ctx: PrivateLabelCtx): string {
    const side = ctx.side === 'buy' ? '多' : '空';
    const qty = this.formatQty(ctx.quantity);
    const sign = ctx.pnl >= 0 ? '+' : '-';
    const pnl = Math.abs(ctx.pnl).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const pct = `${ctx.pnlPct >= 0 ? '+' : ''}${ctx.pnlPct.toFixed(2)}%`;
    const pos = this.privateSnap?.positions.find((p) => p.side === ctx.side && Math.abs(p.entryPrice - ctx.entryPrice) < 1e-9 && Math.abs(p.quantity - ctx.quantity) < 1e-12);
    const lev = Number((pos?.meta as PrivatePositionMeta | undefined)?.leverage || 0);
    return `${side} ${qty}${lev > 0 ? ` · ${lev}x` : ''} · ${sign}$${pnl} (${pct})`;
  }

  private formatQty(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value)) return '—';
    return value.toLocaleString('en-US', { maximumFractionDigits: 6 });
  }

  private formatSigned(value: number | null | undefined, digits = 2): string {
    if (value == null || !Number.isFinite(value)) return '—';
    const sign = value > 0 ? '+' : value < 0 ? '-' : '';
    return `${sign}${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  private setPrivatePanelOpen(open: boolean): void {
    if (open && this.alertPanelOpen) this.setAlertPanelOpen(false);
    this.privatePanelOpen = open;
    this.$('live-private-panel').classList.toggle('live-hidden', !open);
    this.$('live-private-btn').setAttribute('aria-expanded', String(open));
    if (open) this.renderPrivatePanel();
  }

  private setPrivateOverlay(enabled: boolean): void {
    this.privateOverlayOn = enabled;
    writeStorage(STORAGE.privateOverlay, enabled ? '1' : '0');
    if (enabled) {
      if (this.privateConfigured) {
        this.privateState = 'idle';
        this.startPrivateLoop();
        void this.pollPrivateNow();
      }
    } else {
      this.stopPrivateLoop();
      this.privateState = 'off';
      this.applyPrivateOverlay(null);
    }
    this.renderPrivateButton();
    this.renderPrivateCard();
    this.renderPrivatePanel();
  }

  private async savePrivate(form: HTMLFormElement): Promise<void> {
    if (this.privateSaving) return;
    const keyInput = form.querySelector<HTMLInputElement>('#live-private-key');
    const secretInput = form.querySelector<HTMLInputElement | HTMLTextAreaElement>('#live-private-secret');
    const errEl = form.querySelector<HTMLElement>('#live-private-form-error');
    const apiKey = keyInput?.value.trim() || '';
    const apiSecret = secretInput?.value.trim() || '';
    if (errEl) errEl.textContent = '';
    if (!apiKey || !apiSecret) {
      if (errEl) errEl.textContent = '请把 API Key 和 API Secret 都填上。';
      return;
    }
    this.privateSaving = true;
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) { submit.disabled = true; submit.textContent = '正在校验密钥…'; }
    try {
      const response = await fetch('/api/binance/private/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey, apiSecret }),
      });
      let data: (PrivateStatusResponse & { error?: string }) | null = null;
      try { data = await response.json(); } catch { data = null; }
      if (!response.ok || !data?.ok) throw new Error(data?.error || `保存失败（HTTP ${response.status}）`);
      if (this.closed) return;
      if (keyInput) keyInput.value = '';
      if (secretInput) secretInput.value = '';
      this.privateConfigured = true;
      this.privateKeyMasked = data.apiKey || '';
      this.privateError = '';
      this.privateState = this.privateOverlayOn ? 'idle' : 'off';
      this.renderPrivateButton();
      this.renderPrivateCard();
      this.renderPrivatePanel();
      if (this.privateOverlayOn) {
        this.startPrivateLoop();
        void this.pollPrivateNow();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (errEl) errEl.textContent = message;
    } finally {
      this.privateSaving = false;
      if (submit) { submit.disabled = false; submit.textContent = '保存并连接'; }
    }
  }

  private async clearPrivate(): Promise<void> {
    try {
      await fetch('/api/binance/private/clear', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    } catch { /* 即使请求失败也先把本地显示复位 */ }
    if (this.closed) return;
    this.stopPrivateLoop();
    this.privateConfigured = false;
    this.privateKeyMasked = '';
    this.privateSnap = null;
    this.privateError = '';
    this.privateState = 'off';
    this.applyPrivateOverlay(null);
    this.renderPrivateButton();
    this.renderPrivateCard();
    this.renderPrivatePanel();
  }

  private renderPrivateButton(): void {
    const btn = this.root.querySelector<HTMLElement>('#live-private-btn');
    if (!btn) return;
    const label = btn.querySelector<HTMLElement>('#live-private-btn-label');
    let cls = 'off';
    let text = '实盘 · 只读';
    let title = '实盘只读：点击设置 API Key，在图上画持仓线与挂单线';
    if (this.privateConfigured) {
      if (!this.privateOverlayOn) {
        cls = 'off'; text = '实盘已隐藏'; title = '币安实盘叠加层已关闭，点击可重新开启';
      } else if (this.privateState === 'live') {
        cls = 'live'; text = '实盘 · 只读';
        title = `币安实盘已连接（${this.privateKeyMasked}）· 持仓线 / 挂单线每秒刷新 · 点此设置`;
      } else if (this.privateState === 'connecting') {
        cls = 'pending'; text = '实盘连接中'; title = '正在读取币安持仓与挂单…';
      } else if (this.privateState === 'stale' || this.privateState === 'error') {
        cls = 'error'; text = '实盘异常'; title = `币安实盘查询失败：${this.privateError || '未知错误'}`;
      } else {
        cls = 'on'; text = '实盘 · 只读';
        title = `已配置（${this.privateKeyMasked}）；切到币安永续品种即显示持仓线与挂单线`;
      }
    }
    btn.className = `live-chip live-private-btn ${cls}`;
    btn.title = title;
    btn.setAttribute('aria-label', title);
    if (label) label.textContent = text;
  }

  private renderPrivateCard(): void {
    const card = this.root.querySelector<HTMLElement>('#live-private-card');
    if (!card) return;
    const meta = this.symbols.get(this.activeId);
    const snap = this.privateSnap;
    if (!this.privateConfigured || !this.privateOverlayOn || !snap || !meta || meta.source !== 'binance' || snap.symbol !== meta.symbol) {
      card.classList.add('live-hidden');
      card.innerHTML = '';
      return;
    }
    // 当前品种既没有持仓也没有挂单时保持图表干净（异常时例外：下面会显示"上次快照"提示）
    if (snap.positions.length === 0 && snap.orders.length === 0 && this.privateState !== 'stale') {
      card.classList.add('live-hidden');
      card.innerHTML = '';
      return;
    }
    const digits = Math.max(0, Math.min(8, meta.digits || 2));
    const rows: string[] = [];
    for (const p of snap.positions) {
      const pm = (p.meta || {}) as PrivatePositionMeta;
      const direction = p.side === 'buy' ? 1 : -1;
      const mark = Number(p.markPrice ?? 0);
      const pnl = Number.isFinite(Number(pm.unrealizedPnl)) ? Number(pm.unrealizedPnl) : (mark > 0 ? (mark - p.entryPrice) * p.quantity * direction : 0);
      const roe = typeof pm.roe === 'number' && Number.isFinite(pm.roe) ? pm.roe : null;
      const lev = Number(pm.leverage || 0);
      const liq = Number(pm.liquidationPrice || 0);
      const marginLabel = String(pm.marginType || '').toUpperCase() === 'ISOLATED' ? '逐仓' : '全仓';
      const pnlText = `${pnl >= 0 ? '+' : '-'}${Math.abs(pnl).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${roe != null ? ` (${roe >= 0 ? '+' : ''}${roe.toFixed(2)}%)` : ''}`;
      rows.push(`<div class="lvp-card-row lvp-pos ${p.side === 'buy' ? 'long' : 'short'}">`
        + `<span class="lvp-side">${p.side === 'buy' ? '多' : '空'}</span>`
        + `<span class="lvp-main">${esc(meta.symbol)} ${esc(this.formatQty(p.quantity))}</span>`
        + `<span>开仓 ${esc(this.formatPrice(p.entryPrice, digits))}</span>`
        + `<span>标记 ${esc(this.formatPrice(mark, digits))}</span>`
        + `<span class="lvp-pnl ${pnl >= 0 ? 'up' : 'down'}">浮盈 ${esc(pnlText)} USDT</span>`
        + (liq > 0 ? `<span>强平 ${esc(this.formatPrice(liq, digits))}</span>` : '')
        + (lev > 0 ? `<span>${marginLabel} ${esc(String(lev))}x</span>` : '')
        + '</div>');
    }
    const summary: string[] = [];
    if (snap.orders.length > 0) summary.push(`<span>挂单 ${snap.orders.length} 笔（已画在图上）</span>`);
    if (snap.skippedCount > 0) summary.push(`<span class="lvp-muted">另有 ${snap.skippedCount} 笔追踪止损等暂未画线</span>`);
    if (snap.account) {
      const acc = snap.account;
      summary.push(`<span>合约账户可用 ${esc(acc.availableBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))} USDT</span>`);
      summary.push(`<span>未实现 <b class="${acc.totalUnrealizedProfit >= 0 ? 'up' : 'down'}">${esc(this.formatSigned(acc.totalUnrealizedProfit))}</b></span>`);
    }
    if (summary.length > 0) rows.push(`<div class="lvp-card-row lvp-account">${summary.join('')}</div>`);
    if (this.privateState === 'stale') rows.push(`<div class="lvp-card-row lvp-warn">实盘更新暂时失败，图上显示的是上次快照：${esc(this.privateError)}</div>`);
    if (rows.length === 0) {
      card.classList.add('live-hidden');
      card.innerHTML = '';
      return;
    }
    card.title = (snap.warnings || []).join('；');
    card.innerHTML = rows.join('');
    card.classList.remove('live-hidden');
  }

  private privateStatusText(): string {
    if (!this.privateConfigured) return '未配置';
    switch (this.privateState) {
      case 'off': return '叠加层已关闭';
      case 'connecting': return '正在连接币安…';
      case 'live': {
        const at = this.privateSnap?.updatedAt || Date.now();
        return `已连接 · 每秒刷新 · ${new Date(at).toLocaleTimeString('zh-CN', { hour12: false })}`;
      }
      case 'stale': return `更新失败（显示上次快照）：${this.privateError}`;
      case 'error': return `查询失败：${this.privateError}`;
      default: {
        const meta = this.symbols.get(this.activeId);
        return meta && meta.source === 'binance' ? '等待查询…' : '当前是 MT5 品种 · 切到币安永续品种后显示实盘线';
      }
    }
  }

  private updatePrivatePanelStatus(): void {
    if (!this.privatePanelOpen) return;
    const el = this.root.querySelector<HTMLElement>('#live-private-status-text');
    if (!el) return;
    el.textContent = this.privateStatusText();
    const dot = el.parentElement?.querySelector<HTMLElement>('.lvp-dot');
    if (dot) dot.className = `lvp-dot ${this.privateState}`;
  }

  private renderPrivatePanel(): void {
    const body = this.root.querySelector<HTMLElement>('#live-private-body');
    if (!body) return;
    if (this.privateConfigured) {
      body.innerHTML = `
        <div class="lvp-status-row"><span class="lvp-dot ${esc(this.privateState)}"></span><span id="live-private-status-text">${esc(this.privateStatusText())}</span></div>
        <div class="lvp-meta">API Key：${esc(this.privateKeyMasked)}（已打码显示） · 只保存在本机</div>
        <label class="lvp-toggle"><input type="checkbox" id="live-private-overlay-toggle" ${this.privateOverlayOn ? 'checked' : ''} /> 在图表上显示持仓线 / 挂单线</label>
        <div class="lvp-actions"><button type="button" class="lvp-danger" data-private-action="clear">断开并清除本机密钥</button></div>`;
      return;
    }
    body.innerHTML = `
      <form id="live-private-form" autocomplete="off" novalidate>
        <label class="lvp-field"><span>API Key</span><input id="live-private-key" type="text" spellcheck="false" autocomplete="off" placeholder="币安 API 管理里生成的 API Key" /></label>
        <label class="lvp-field"><span>API Secret / 私钥</span><textarea id="live-private-secret" rows="3" spellcheck="false" autocomplete="off" placeholder="系统生成：粘贴 API Secret；自生成：粘贴 Ed25519 / RSA 私钥 PEM 整段（含 BEGIN/END 行）"></textarea></label>
        <div class="lvp-error" id="live-private-form-error" role="alert"></div>
        <div class="lvp-actions"><button type="submit" class="lvp-primary">保存并连接</button></div>
      </form>`;
  }

  private setLoading(text: string): void {
    const el = document.getElementById('live-loading');
    const textEl = document.getElementById('live-loading-text');
    if (textEl) textEl.textContent = text;
    el?.classList.remove('live-hidden');
  }

  private hideLoading(): void {
    this.root.querySelector('#live-loading')?.classList.add('live-hidden');
  }

  private showChartError(message: string): void {
    const box = this.$('live-chart-error');
    this.$('live-chart-error-msg').textContent = message;
    if (!box.querySelector('#live-chart-retry')) {
      const btn = document.createElement('button');
      btn.type = 'button'; btn.id = 'live-chart-retry'; btn.className = 'live-retry'; btn.textContent = '重试';
      box.querySelector('.live-chart-error-card')?.appendChild(btn);
    }
    box.classList.remove('live-hidden');
    this.hideLoading();
  }

  private hideChartError(): void {
    this.$('live-chart-error').classList.add('live-hidden');
  }

  private async reloadActive(): Promise<void> {
    if (!this.widget || !this.activeId) return;
    const generation = ++this.chartGeneration;
    this.chartOwnerId = '';
    this.chartOwnerTf = '';
    this.hideChartError();
    this.setLoading('正在重新加载…');
    try {
      await this.widget.setSymbol(this.activeId);
      if (this.closed || generation !== this.chartGeneration) return;
      this.restoreDrawings(this.activeId);
      this.chartOwnerTf = this.activeTf;
      this.drawingHistory?.reset();
      this.ensureEma();
      this.applyPrivateOverlay(this.privateSnap);
    } catch (error) {
      if (!this.closed && generation === this.chartGeneration) this.showChartError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!this.closed && generation === this.chartGeneration) { this.hideLoading(); this.scheduleReviewContext(80); }
    }
  }

  private async switchSymbol(id: string): Promise<void> {
    if (!this.chart || !this.widget || id === this.activeId || !this.symbols.has(id)) return;
    this.saveDrawingsNow();
    const generation = ++this.chartGeneration;
    // 图表里的画线还属于旧品种：加载新品种期间（冷门品种首次取数可能耗时数秒）任何 drawing 事件都不写盘
    this.chartOwnerId = '';
    this.chartOwnerTf = '';
    this.activeId = id;
    writeStorage(STORAGE.active, id);
    if (this.alertPanelOpen && !this.alertEditingId) this.populateAlertSymbols(true);
    this.quotes.delete(id);
    this.feedState = '';
    this.feedError = '';
    this.privateSnap = null;
    this.privateError = '';
    this.privateState = this.privateConfigured && this.privateOverlayOn ? 'idle' : 'off';
    this.applyPrivateOverlay(null);
    this.renderPrivateButton();
    this.renderPrivateCard();
    this.hideChartError();
    this.renderSidebar();
    this.updateHeader();
    this.updateHint();
    this.setLoading('正在加载 K 线…');
    try {
      await this.widget.setSymbol(id);
      if (this.closed || generation !== this.chartGeneration || this.activeId !== id) return;
      this.restoreDrawings(id);
      this.chartOwnerTf = this.activeTf;
      this.drawingHistory?.reset();
      this.ensureEma();
      this.applyPrivateOverlay(null);
      this.updateHeader();
      void this.pollQuotesNow();
      void this.pollPrivateNow();
    } catch (error) {
      if (!this.closed && generation === this.chartGeneration && this.activeId === id) this.showChartError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!this.closed && generation === this.chartGeneration && this.activeId === id) { this.hideLoading(); this.scheduleReviewContext(80); }
    }
  }

  private async switchTimeframe(tf: LiveTf): Promise<void> {
    if (!this.widget || tf === this.activeTf) return;
    this.saveDrawingsNow();
    const generation = ++this.chartGeneration;
    this.activeTf = tf;
    this.chartOwnerTf = '';
    writeStorage(STORAGE.timeframe, tf);
    this.hideChartError();
    this.updateHeader();
    this.setLoading('正在切换周期…');
    try {
      await this.widget.setTimeframe(tf as TimeFrame);
      if (this.closed || generation !== this.chartGeneration || this.activeTf !== tf) return;
      this.restoreDrawings(this.activeId);
      this.chartOwnerTf = tf;
      this.drawingHistory?.reset();
      this.ensureEma();
      this.applyPrivateOverlay(this.privateSnap);
    } catch (error) {
      if (!this.closed && generation === this.chartGeneration) this.showChartError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!this.closed && generation === this.chartGeneration) { this.hideLoading(); this.scheduleReviewContext(80); }
    }
  }

  private updateHint(): void {
    // 图表底部的快捷键提示条已按需求移除（界面不再显示任何操作说明文字）。
  }

  /** 只有明确的切换按钮走这里：先等复盘界面就绪，再撤掉实盘覆盖层，切换过程不露空白。 */
  private async switchToReview(): Promise<void> {
    if (this.closed || this.switchingToReview) return;
    this.switchingToReview = true;
    const btn = this.root.querySelector<HTMLButtonElement>('#live-close');
    const label = btn?.querySelector('span');
    if (btn) btn.disabled = true;
    if (label) label.textContent = '切换中…';
    try {
      await this.onSwitchToReview?.();
      if (!this.closed) this.close();
    } catch {
      // 复盘加载失败时保留实盘，恢复按钮供重试（具体错误由主界面提示）。
      this.switchingToReview = false;
      if (btn) btn.disabled = false;
      if (label) label.textContent = '复盘';
    }
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.reviewContextTimer != null) { window.clearInterval(this.reviewContextTimer); this.reviewContextTimer = undefined; }
    if (this.reviewContextDebounce != null) { window.clearTimeout(this.reviewContextDebounce); this.reviewContextDebounce = undefined; }
    this.reviewContextDirty = false;
    try { this.reviewContextAbort?.abort(); } catch { /* ignore */ }
    this.finishPinDrag(true);
    this.saveDrawingsNow();
    if (this.quoteTimer != null) window.clearTimeout(this.quoteTimer);
    if (this.catalogRetryTimer != null) window.clearTimeout(this.catalogRetryTimer);
    if (this.volumeRefreshTimer != null) window.clearTimeout(this.volumeRefreshTimer);
    this.stopPrivateLoop();
    this.stopAlertLoop();
    this.hideAlertToast();
    if (this.saveTimer != null) window.clearTimeout(this.saveTimer);
    if (this.searchDebounce != null) window.clearTimeout(this.searchDebounce);
    for (const fn of this.cleanup.splice(0)) { try { fn(); } catch { /* ignore */ } }
    try { this.drawingHistory?.dispose(); } catch { /* ignore */ }
    this.drawingHistory = null;
    try { this.drawingDefaults?.dispose(); } catch { /* ignore */ }
    this.drawingDefaults = null;
    try { this.widget?.destroy(); } catch { /* ignore */ }
    this.widget = null;
    this.chart = null;
    delete window.__liveDesk;
    this.root.remove();
    try {
      void fetch('/api/live/release', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', keepalive: true,
      }).catch(() => undefined);
      this.clearReviewContext();
    } catch { /* ignore */ }
  }
}
