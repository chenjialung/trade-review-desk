export type InstrumentId = 'XAUUSD' | 'WTI' | 'EURUSD' | 'USDJPY' | 'US500' | 'XAUUSDT' | 'CLUSDT';

/** 行情来源：MT5 本机终端 / 币安 USDⓈ-M 合约公开行情 */
export type InstrumentSource = 'mt5' | 'binance';

export interface InstrumentDef {
  id: InstrumentId;
  /** 中文名，例如“黄金” */
  name: string;
  /** 英文品种说明 */
  subtitle: string;
  /** 图标圆点里的那个字 */
  glyph: string;
  color: string;
  pricePrecision: number;
  minTick: number;
  type: string;
  exchange: string;
  digits: number;
  source: InstrumentSource;
  /** 币安合约代码（source === 'binance' 时有效） */
  binanceSymbol?: string;
  demo: {
    startPrice: number;
    /** 每分钟对数波动基准 */
    volPerMinute: number;
    /** 每根一分钟 K 线的最大影线（价格单位） */
    wick: number;
    /** 演示用的成交量基数 */
    volumeBase: number;
    /** 演示种子的附加扰动 */
    seed: number;
  };
}

export const INSTRUMENTS: readonly InstrumentDef[] = [
  {
    id: 'XAUUSD',
    name: '黄金',
    subtitle: '现货黄金',
    glyph: '金',
    color: '#f5c542',
    pricePrecision: 2,
    minTick: 0.01,
    type: 'commodity',
    exchange: 'LOCAL',
    digits: 2,
    source: 'mt5',
    demo: { startPrice: 3600.0, volPerMinute: 0.00020, wick: 0.65, volumeBase: 420, seed: 11 },
  },
  {
    id: 'WTI',
    name: '原油',
    subtitle: 'WTI 原油',
    glyph: '油',
    color: '#ef8a4c',
    pricePrecision: 3,
    minTick: 0.001,
    type: 'commodity',
    exchange: 'LOCAL',
    digits: 3,
    source: 'mt5',
    demo: { startPrice: 81.2, volPerMinute: 0.00038, wick: 0.032, volumeBase: 260, seed: 23 },
  },
  {
    id: 'EURUSD',
    name: '欧美',
    subtitle: '欧元 / 美元',
    glyph: '欧',
    color: '#4c8dff',
    pricePrecision: 5,
    minTick: 0.00001,
    type: 'forex',
    exchange: 'LOCAL',
    digits: 5,
    source: 'mt5',
    demo: { startPrice: 1.0665, volPerMinute: 0.00011, wick: 0.00014, volumeBase: 180, seed: 37 },
  },
  {
    id: 'USDJPY',
    name: '日美',
    subtitle: '美元 / 日元',
    glyph: '日',
    color: '#ef6b8a',
    pricePrecision: 3,
    minTick: 0.001,
    type: 'forex',
    exchange: 'LOCAL',
    digits: 3,
    source: 'mt5',
    demo: { startPrice: 161.8, volPerMinute: 0.00010, wick: 0.032, volumeBase: 210, seed: 53 },
  },
  {
    id: 'US500',
    name: '美500',
    subtitle: '标普 500 指数',
    glyph: '美',
    color: '#5b8def',
    pricePrecision: 2,
    minTick: 0.01,
    type: 'index',
    exchange: 'LOCAL',
    digits: 2,
    source: 'mt5',
    demo: { startPrice: 6000.0, volPerMinute: 0.00012, wick: 6.0, volumeBase: 300, seed: 47 },
  },
  {
    id: 'XAUUSDT',
    name: '币安黄金',
    subtitle: '币安合约 XAUUSDT（1m）',
    glyph: '金',
    color: '#e0b341',
    pricePrecision: 2,
    minTick: 0.01,
    type: 'commodity',
    exchange: 'BINANCE',
    digits: 2,
    source: 'binance',
    binanceSymbol: 'XAUUSDT',
    demo: { startPrice: 3600.0, volPerMinute: 0.00020, wick: 0.65, volumeBase: 420, seed: 61 },
  },
  {
    id: 'CLUSDT',
    name: '币安原油',
    subtitle: '币安合约 CLUSDT（1m）',
    glyph: '油',
    color: '#c97b3d',
    pricePrecision: 2,
    minTick: 0.01,
    type: 'commodity',
    exchange: 'BINANCE',
    digits: 2,
    source: 'binance',
    binanceSymbol: 'CLUSDT',
    demo: { startPrice: 76.0, volPerMinute: 0.00038, wick: 0.032, volumeBase: 260, seed: 71 },
  },
] as const;

/** MT5 品种（走 /api/mt5/update） */
export const MT5_INSTRUMENTS = INSTRUMENTS.filter((item) => item.source === 'mt5');
/** 币安品种（走 /api/binance/update） */
export const BINANCE_INSTRUMENTS = INSTRUMENTS.filter((item) => item.source === 'binance');

export const INSTRUMENT_MAP: Record<InstrumentId, InstrumentDef> = Object.fromEntries(
  INSTRUMENTS.map((item) => [item.id, item]),
) as Record<InstrumentId, InstrumentDef>;

export function isInstrumentId(value: string): value is InstrumentId {
  return value in INSTRUMENT_MAP;
}

/** 券商/交易所返回的品种代码 → 本工具的品种 id（找不到时返回 null）。 */
export function resolveInstrumentId(raw: string): InstrumentId | null {
  const code = String(raw || '').trim().toUpperCase().replace(/[.\-_#]/g, '');
  if (!code) return null;
  if (isInstrumentId(code)) return code;
  const alias: Record<string, InstrumentId> = {
    XAUUSD: 'XAUUSD',
    GOLD: 'XAUUSD',
    XAU: 'XAUUSD',
    XAUUSDT: 'XAUUSDT',
    XTIUSD: 'WTI',
    USOIL: 'WTI',
    WTIUSD: 'WTI',
    WTI: 'WTI',
    CLUSDT: 'CLUSDT',
    CL: 'CLUSDT',
    EURUSD: 'EURUSD',
    USDJPY: 'USDJPY',
  };
  return alias[code] ?? null;
}

export interface TimeframeDef {
  id: TimeframeId;
  label: string;
  title: string;
  seconds: number;
}

export type TimeframeId = '1m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d';

export const TIMEFRAMES: readonly TimeframeDef[] = [
  { id: '1m', label: '1m', title: '1 分钟', seconds: 60 },
  { id: '5m', label: '5m', title: '5 分钟', seconds: 5 * 60 },
  { id: '15m', label: '15m', title: '15 分钟', seconds: 15 * 60 },
  { id: '30m', label: '30m', title: '30 分钟', seconds: 30 * 60 },
  { id: '1h', label: '1H', title: '1 小时', seconds: 60 * 60 },
  { id: '4h', label: '4H', title: '4 小时', seconds: 4 * 60 * 60 },
  { id: '1d', label: '1D', title: '1 天（北京时间）', seconds: 24 * 60 * 60 },
] as const;

export const TIMEFRAME_MAP: Record<TimeframeId, TimeframeDef> = Object.fromEntries(
  TIMEFRAMES.map((item) => [item.id, item]),
) as Record<TimeframeId, TimeframeDef>;

export function isTimeframeId(value: string): value is TimeframeId {
  return value in TIMEFRAME_MAP;
}

/** 把秒数格式化为源周期可读文本。 */
export function formatIntervalSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '未知';
  if (seconds % 86400 === 0) return `${seconds / 86400} 天`;
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return `${seconds} 秒`;
}

/** 源 K 线周期能否聚合成目标周期。 */
export function canAggregate(sourceSeconds: number, targetSeconds: number): boolean {
  if (!Number.isFinite(sourceSeconds) || sourceSeconds <= 0) return false;
  if (targetSeconds < sourceSeconds) return false;
  if (targetSeconds === sourceSeconds) return true;
  return targetSeconds % sourceSeconds === 0;
}

export const APP_STORAGE = {
  layoutPrefix: 'trade-review-desk:layout:',
  activeSymbol: 'trade-review-desk:ui:symbol',
  activeTimeframe: 'trade-review-desk:ui:timeframe',
  gridVisible: 'trade-review-desk:ui:grid',
  tradeMarksVisible: 'trade-review-desk:ui:trade-marks',
  crosshairVisible: 'trade-review-desk:ui:crosshair',
  theme: 'trade-review-desk:ui:theme',
} as const;
