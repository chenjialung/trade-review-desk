import {
  BackupError,
  buildMarkdownReport,
  buildTradeNoteTemplate,
  exportBackup,
  groupStats,
  importBackup,
  parseBackup,
  serializeBackup,
  toStatTradesFromRecords,
  computeStats,
  type Execution,
  type JournalRepository,
  type ReviewNote,
  type TradeRecord,
} from 'review-journal-core';
import { INSTRUMENTS, INSTRUMENT_MAP, isInstrumentId, type InstrumentId } from './config';

/**
 * 交易日志的扩展字段：服务端 SQLite 里存了这些，core 的 TradeRecord 没有。
 * 全部可选，不影响统计（统计只认 core 字段）。
 */
export interface TradeRecordEx extends TradeRecord {
  /** 平台：MT5 / 币安 / 手工 */
  platform?: string;
  /** 记录来源：MT5 / 币安截图 / 复盘台 */
  source?: string;
  /** 手续费（账户货币，负数表示支出） */
  fee?: number | null;
  /** 库存费 */
  swap?: number | null;
  /** 毛利（未扣手续费） */
  grossPnl?: number | null;
  /** 每 1 个价格单位对应的金额（用于由止损价推算风险金额） */
  riskPerPrice?: number | null;
  /** 出场原因：止盈 / 止损 / 手动平仓 / 结构失效 / 回本离场 */
  exitReason?: string;
  /** 是否符合交易计划：符合 / 偏离 / 违规 */
  compliant?: string;
  /** 实盘 / 模拟 */
  mode?: string;
  /** 止损来源：auto = 系统识别，manual = 手工填写（同步时不会被覆盖） */
  slSrc?: string;
  /** R 可疑（|R|>8，多半是止损识别错了），不参与 R 统计 */
  suspect?: boolean;
}

/* ───────────────────────── HTTP 仓储（SQLite 落盘） ───────────────────────── */

const API = '/api/journal';

async function callJson(url: string, body?: unknown): Promise<any> {
  const response = await fetch(url, body === undefined
    ? { method: 'GET' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let payload: any = null;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`本地服务返回异常（HTTP ${response.status}）。请通过“启动复盘台.bat”打开页面。`);
  }
  if (!response.ok || payload?.ok === false) {
    throw new Error(payload?.error || payload?.msg || `请求失败（HTTP ${response.status}）`);
  }
  return payload;
}

function httpCollection<T extends { id: string }>(plural: string, singular: string) {
  return {
    list: async (): Promise<T[]> => (await callJson(`${API}/${plural}`))[plural] as T[],
    get: async (id: string): Promise<T | undefined> => (await callJson(`${API}/${plural}`))[plural]
      .find((item: T) => item.id === id),
    upsert: async (entity: T): Promise<void> => {
      await callJson(`${API}/${singular}`, { [singular]: entity });
    },
    delete: async (id: string): Promise<void> => {
      await callJson(`${API}/${singular}/delete`, { id });
    },
    clear: async (): Promise<void> => {
      await callJson(`${API}/${plural}/clear`, {});
    },
  };
}

let repo: JournalRepository | null = null;

export function getJournalRepository(): JournalRepository {
  if (repo) return repo;
  const emptyExecutions = {
    list: async (): Promise<Execution[]> => [],
    get: async (): Promise<Execution | undefined> => undefined,
    upsert: async (): Promise<void> => undefined,
    delete: async (): Promise<void> => undefined,
    clear: async (): Promise<void> => undefined,
  };
  repo = {
    trades: httpCollection<TradeRecord>('trades', 'trade'),
    notes: httpCollection<ReviewNote>('notes', 'note'),
    executions: emptyExecutions,
  } as JournalRepository;
  return repo;
}

/* ───────────────────────── 自动记账接口 ───────────────────────── */

export interface SyncedRow {
  ext_id: string;
  platform?: string;
  symbol?: string;
  side?: string;
  qty?: number | null;
  entry_price?: number | null;
  exit_price?: number | null;
  sl?: number | null;
  tp?: number | null;
  open_time?: string;
  close_time?: string;
  profit?: number | null;
  commission?: number | null;
  swap?: number | null;
  net?: number | null;
  risk_per_price?: number | null;
  source?: string;
}

/** 同步 MT5 历史成交（只读 MT5，写入本机 SQLite） */
export async function syncMt5Deals(days = 30): Promise<{ scanned: number; added: number; updated: number; account?: string; server?: string }> {
  const payload = await callJson('/api/mt5/deals', { days });
  if (payload.ok === false) throw new Error(payload.msg || '同步失败');
  return payload as { scanned: number; added: number; updated: number; account?: string; server?: string };
}

/** 识别币安成交截图，返回待确认的行（不落库） */
export async function ocrScreenshot(dataUrl: string): Promise<{ rows: SyncedRow[]; skipped: string[]; text: string }> {
  const payload = await callJson('/api/ocr', { image: dataUrl });
  if (payload.ok === false) throw new Error(payload.msg || '识别失败');
  return { rows: (payload.rows ?? []) as SyncedRow[], skipped: (payload.skipped ?? []) as string[], text: String(payload.text ?? '') };
}

/** 把确认过的行写入数据库（同一 ext_id 覆盖行情字段，保留手填的止损/备注） */
export async function importSyncedRows(rows: SyncedRow[]): Promise<{ added: number; updated: number }> {
  return (await callJson(`${API}/import-rows`, { rows })) as { added: number; updated: number };
}

/* ───────────────────────── 通用工具 ───────────────────────── */

/** 便携的 HTML 转义（日志弹窗独立渲染，不依赖 main.ts 的 esc）。 */
export function h(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] as string));
}

const BJ_OFFSET = 8 * 3600 * 1000;

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** 北京时间的各字段（把 epoch 当作 UTC+8 读）。 */
function bjParts(ms: number) {
  const d = new Date(ms + BJ_OFFSET);
  return {
    y: d.getUTCFullYear(),
    m: pad(d.getUTCMonth() + 1),
    d: pad(d.getUTCDate()),
    hh: pad(d.getUTCHours()),
    mm: pad(d.getUTCMinutes()),
  };
}

/** 把 epoch ms 格式化为 'YYYY-MM-DDTHH:mm'（北京时间，配合 input[type=datetime-local]）。 */
export function toInputTime(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return '';
  const p = bjParts(ms);
  return `${p.y}-${p.m}-${p.d}T${p.hh}:${p.mm}`;
}

export function fromInputTime(value: string): number | undefined {
  const v = (value ?? '').trim();
  if (!v) return undefined;
  const ms = Date.parse(v.length <= 10 ? `${v}T00:00:00+08:00` : `${v}:00+08:00`);
  return Number.isFinite(ms) ? ms : undefined;
}

export function fmtTime(ms: number | undefined, withTime = true): string {
  if (ms == null || !Number.isFinite(ms)) return '—';
  const p = bjParts(ms);
  const date = `${p.y}-${p.m}-${p.d}`;
  return withTime ? `${date} ${p.hh}:${p.mm}` : date;
}

export function todayIso(): string {
  const p = bjParts(Date.now());
  return `${p.y}-${p.m}-${p.d}`;
}

/** 北京时间的小时（0-23），用于判断交易时段。 */
export function bjHour(ms: number): number {
  return new Date(ms + BJ_OFFSET).getUTCHours();
}

export function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

export function fmtNum(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

export function fmtPct(value: number | null | undefined, digits = 1): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${(value * 100).toFixed(digits)}%`;
}

export function fmtSigned(value: number | null | undefined, digits = 2): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const s = value.toFixed(digits);
  return value > 0 ? `+${s}` : s;
}

export function id(prefix = 't'): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}

/* ───────────────────────── 筛选与统计 ───────────────────────── */

export interface TradeFilter {
  symbol?: InstrumentId | '';
  setup?: string;
  from?: string;
  to?: string;
}

export function filterTrades<T extends TradeRecord>(trades: T[], filter: TradeFilter): T[] {
  let out = trades.slice();
  if (filter.symbol) out = out.filter((t) => t.symbol === filter.symbol);
  if (filter.setup) out = out.filter((t) => t.setup === filter.setup);
  if (filter.from) {
    const fromMs = fromInputTime(filter.from);
    if (fromMs != null) out = out.filter((t) => (t.exitTime ?? t.entryTime) >= fromMs);
  }
  if (filter.to) {
    const toMs = fromInputTime(filter.to);
    if (toMs != null) out = out.filter((t) => (t.exitTime ?? t.entryTime) <= toMs + 86400_000 - 1);
  }
  return out;
}

export function sortTradesDesc<T extends TradeRecord>(trades: T[]): T[] {
  return trades.slice().sort((a, b) => (b.exitTime ?? b.entryTime) - (a.exitTime ?? a.entryTime));
}

/**
 * 统计 / 报告专用：suspect（|R|>8，多半是止损识别错了）的记录去掉 rMultiple 与 riskAmount。
 * journal-core 的 toStatTradesFromRecords 在 rMultiple 缺省而 riskAmount>0 时会用 pnl/riskAmount 重新推导 R，
 * 所以只省略 rMultiple 不够；两个字段都去掉，这笔交易才真正不进入平均 R / 总 R 统计（盈亏、胜率等不受影响）。
 * 返回的是浅拷贝，不会改动列表与编辑表单里显示的原记录。
 */
function omitSuspectRisk(records: TradeRecord[]): TradeRecord[] {
  return records.map((record) => {
    const ex = record as TradeRecordEx;
    if (!ex.suspect) return record;
    const { rMultiple: _r, riskAmount: _risk, ...rest } = ex;
    return rest as TradeRecord;
  });
}

/** 给统计 / 分组用的 StatTrade 列表（已排除 R 可疑记录的 R 推导）。 */
export function toStatTradesForStats(trades: TradeRecord[]) {
  return toStatTradesFromRecords(omitSuspectRisk(trades));
}

export function statsForTrades(trades: TradeRecord[]) {
  const statTrades = toStatTradesForStats(trades);
  return computeStats(statTrades, { startingEquity: 10_000 });
}

export function statsBySetup(trades: TradeRecord[]) {
  return groupStats(toStatTradesForStats(trades), 'setup', { startingEquity: 10_000 });
}

export function statsBySymbol(trades: TradeRecord[]) {
  return groupStats(toStatTradesForStats(trades), 'symbol', { startingEquity: 10_000 });
}

export function buildReportForTrades(trades: TradeRecord[], notes: ReviewNote[], startingEquity = 10000): string {
  return buildMarkdownReport(
    { trades: omitSuspectRisk(trades), notes },
    { title: '复盘台 · 交易复盘报告', startingEquity, timezone: 'Asia/Shanghai', recentLimit: 30, includeNotes: true },
  );
}

export function makeTemplate(trade: TradeRecord): string {
  return buildTradeNoteTemplate(trade, 'Asia/Shanghai');
}

export async function backupToJson(): Promise<string> {
  const backup = await exportBackup(getJournalRepository(), { app: 'trade-review-desk' });
  return serializeBackup(backup);
}

export async function restoreFromJson(text: string, mode: 'replace' | 'merge'): Promise<{ trades: number; notes: number; executions: number }> {
  try {
    const backup = parseBackup(text);
    return await importBackup(getJournalRepository(), backup, { mode });
  } catch (error) {
    if (error instanceof BackupError) throw new Error(error.message);
    throw error;
  }
}

/** 所有品种代码（含自定义）的展示信息。 */
export function symbolMeta(symbol: string): { name: string; color: string; glyph: string } {
  if (isInstrumentId(symbol) && INSTRUMENT_MAP[symbol as InstrumentId]) {
    const def = INSTRUMENT_MAP[symbol as InstrumentId];
    return { name: def.name, color: def.color, glyph: def.glyph };
  }
  return { name: symbol, color: '#8b93a6', glyph: symbol.slice(0, 1).toUpperCase() || '?' };
}

export function instrumentOptions(selected: string): string {
  return INSTRUMENTS.map(
    (d) => `<option value="${d.id}"${d.id === selected ? ' selected' : ''}>${d.name} · ${d.id}</option>`,
  ).join('');
}

/** 给输入框的数值格式化（保留原有精度，不补零）。 */
export function rawNum(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '';
  return String(value);
}

export { buildTradeNoteTemplate, computeStats, groupStats, toStatTradesFromRecords };
export type { Execution, JournalRepository, ReviewNote, TradeRecord };
