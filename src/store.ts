import type { OHLCBar } from '@tradecanvas/chart';
import { isInstrumentId, type InstrumentId, type TimeframeId } from './config';

export interface StoredDataset {
  symbol: InstrumentId;
  /** 源周期（秒），目前标准化的基础数据都是 1 分钟 */
  sourceIntervalSec: number;
  bars: OHLCBar[];
  importedAt: number;
  fileName: string;
  isDemo?: boolean;
  digits?: number;
  brokerSymbol?: string;
  /**
   * 时间基准：'utc' = 真 UTC（现在所有新数据都是这个）。
   * 旧版 MT5 数据是“服务器时间当 UTC”，没有这个字段，迁移时按夏令时规则逐根回拨。
   */
  timeBase?: 'utc';
  /** 另存的长历史日线（用于大周期看图，不参与分钟聚合） */
  dailyBars?: OHLCBar[];
  dailyBarsUpdatedAt?: number;
}

export interface AppPreferences {
  symbol: InstrumentId;
  timeframe: TimeframeId;
}

const DB_NAME = 'trade-review-desk';
const DB_VERSION = 1;
const STORE_NAME = 'datasets';

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前浏览器不支持 IndexedDB，无法保存历史数据。'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'symbol' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('打开本地数据库失败'));
    request.onblocked = () => reject(new Error('本地数据库被其他标签页占用，请关闭多余的复盘台标签页后重试。'));
  });
  return dbPromise;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 操作失败'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务被中止'));
  });
}

export async function getAllDatasets(): Promise<StoredDataset[]> {
  const db = await openDb();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const store = tx.objectStore(STORE_NAME);
  const all = await requestToPromise(store.getAll() as IDBRequest<StoredDataset[]>);
  return all.filter((item) => item && Array.isArray(item.bars));
}

export async function getDataset(symbol: InstrumentId): Promise<StoredDataset | undefined> {
  const db = await openDb();
  const tx = db.transaction(STORE_NAME, 'readonly');
  const store = tx.objectStore(STORE_NAME);
  return (await requestToPromise(store.get(symbol) as IDBRequest<StoredDataset | undefined>)) ?? undefined;
}

export async function putDataset(dataset: StoredDataset): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).put(dataset);
  await txDone(tx);
}

export async function deleteDataset(symbol: InstrumentId): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(STORE_NAME, 'readwrite');
  tx.objectStore(STORE_NAME).delete(symbol);
  await txDone(tx);
}

export function layoutKey(symbol: InstrumentId): string {
  return `trade-review-desk:layout:${symbol}`;
}

export function loadSavedLayout(symbol: InstrumentId): unknown | null {
  try {
    const raw = localStorage.getItem(layoutKey(symbol));
    if (!raw) return null;
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function saveLayout(symbol: InstrumentId, layout: unknown): void {
  try {
    localStorage.setItem(layoutKey(symbol), JSON.stringify(layout));
  } catch {
    // localStorage 写满时不影响当前使用，下一次变更再试。
  }
}

export function clearSavedLayout(symbol: InstrumentId): void {
  try {
    localStorage.removeItem(layoutKey(symbol));
  } catch { /* ignore */ }
}

/* ───────────────────────── 旧 MT5 数据的时间迁移 ───────────────────────── */

/** 某年某月最后一个周日 00:00（按 UTC 计）的毫秒时间戳。month 为 0-11。 */
function lastSundayUtc(year: number, month: number): number {
  const d = new Date(Date.UTC(year, month + 1, 0));
  d.setUTCDate(d.getUTCDate() - d.getUTCDay());
  return d.getTime();
}

/**
 * MT5 旧数据的时间戳是“服务器时间当 UTC”。IC Markets 服务器时区是欧洲夏令时 +3、其余 +2，
 * 这里按该时间戳自身落在哪个区间，返回需要减去的小时数对应的毫秒数。
 */
export function mt5ServerOffsetMs(serverTsMs: number): number {
  const year = new Date(serverTsMs).getUTCFullYear();
  const start = lastSundayUtc(year, 2) + 3_600_000; // 3 月最后一个周日 01:00
  const end = lastSundayUtc(year, 9) + 3_600_000; // 10 月最后一个周日 01:00
  return (serverTsMs >= start && serverTsMs < end ? 3 : 2) * 3_600_000;
}

/** 把布局里所有锚点时间按同一规则回拨（画线锚点 { time, price }）。 */
export function shiftLayoutTimes(layout: unknown, shift: (ms: number) => number): unknown {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key === 'time' && typeof value === 'number' && Number.isFinite(value) && Math.abs(value) > 1e11) {
          out[key] = shift(value);
        } else {
          out[key] = walk(value);
        }
      }
      return out;
    }
    return node;
  };
  return walk(layout);
}

/* ───────────────────────── 顶栏显示偏好：隐藏的品种 ───────────────────────── */

const HIDDEN_SYMBOLS_KEY = 'trade-review-desk:ui:hidden-symbols';

export function loadHiddenSymbols(): Set<InstrumentId> {
  try {
    const raw = localStorage.getItem(HIDDEN_SYMBOLS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    const out = new Set<InstrumentId>();
    if (Array.isArray(list)) for (const item of list) if (typeof item === 'string' && isInstrumentId(item)) out.add(item);
    return out;
  } catch {
    return new Set<InstrumentId>();
  }
}

export function saveHiddenSymbols(symbols: ReadonlySet<InstrumentId>): void {
  try {
    localStorage.setItem(HIDDEN_SYMBOLS_KEY, JSON.stringify([...symbols]));
  } catch { /* ignore */ }
}

/* ───────────────────────── 回放进度（按品种各存一份） ───────────────────────── */

export interface StoredReplaySession {
  symbol: InstrumentId;
  timeframe: TimeframeId;
  time: number;
  until: number;
  savedAt: number;
}

function replayKey(symbol: InstrumentId): string {
  return `trade-review-desk:replay-session:${symbol}`;
}

export function loadReplaySession(symbol: InstrumentId): StoredReplaySession | null {
  try {
    const raw = localStorage.getItem(replayKey(symbol));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredReplaySession> | null;
    if (!parsed || typeof parsed.time !== 'number' || !Number.isFinite(parsed.time)) return null;
    if (typeof parsed.timeframe !== 'string') return null;
    return {
      symbol,
      timeframe: parsed.timeframe as TimeframeId,
      time: parsed.time,
      until: typeof parsed.until === 'number' && Number.isFinite(parsed.until) ? parsed.until : parsed.time,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveReplaySession(session: StoredReplaySession): void {
  try {
    localStorage.setItem(replayKey(session.symbol), JSON.stringify(session));
  } catch { /* ignore */ }
}

export function clearReplaySession(symbol: InstrumentId): void {
  try {
    localStorage.removeItem(replayKey(symbol));
  } catch { /* ignore */ }
}

/* ───────────────────────── 交易日志 → 图上的进出场标记 ───────────────────────── */

export interface StoredTradeMarks {
  /** 持仓区间（入场 → 出场），传给 chart.addTradeZone */
  zone: any | null;
  /** 入场 / 出场箭头，传给 chart.setSignalMarkers */
  markers: any[];
  updatedAt: number;
}

function tradeMarksKey(symbol: InstrumentId): string {
  return `trade-review-desk:trade-marks:${symbol}`;
}

export function loadTradeMarks(symbol: InstrumentId): StoredTradeMarks | null {
  try {
    const raw = localStorage.getItem(tradeMarksKey(symbol));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredTradeMarks> | null;
    if (!parsed || !Array.isArray(parsed.markers)) return null;
    return {
      zone: parsed.zone ?? null,
      markers: parsed.markers,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveTradeMarks(symbol: InstrumentId, marks: StoredTradeMarks): void {
  try {
    localStorage.setItem(tradeMarksKey(symbol), JSON.stringify(marks));
  } catch { /* ignore */ }
}

export function clearTradeMarks(symbol: InstrumentId): void {
  try {
    localStorage.removeItem(tradeMarksKey(symbol));
  } catch { /* ignore */ }
}
