/**
 * review-journal-core（重建版）
 * 原包源码在 2026-12-28 的磁盘事故中丢失；按复盘台实际用到的 API、模型与统计口径重建。
 * 纯 TypeScript、零运行时依赖，可被浏览器（Vite）与 Node 直接引用。
 */
export type Side = 'long' | 'short';
export interface Execution {
    id: string;
    time: number;
    side: 'buy' | 'sell';
    price: number;
    quantity: number;
    fee?: number;
}
export interface TradeRecord {
    id: string;
    symbol: string;
    direction: Side;
    entryTime: number;
    exitTime?: number;
    entryPrice: number;
    exitPrice?: number;
    stopPrice?: number;
    targetPrice?: number;
    quantity?: number;
    pnl?: number;
    riskAmount?: number;
    rMultiple?: number;
    plannedRR?: number;
    setup?: string;
    tags?: string[];
    emotion?: string;
    screenshots?: string[];
    notes?: string;
    createdAt: number;
    updatedAt: number;
    [extra: string]: unknown;
}
export interface ReviewNote {
    id: string;
    date: string;
    symbol?: string;
    title: string;
    contentMarkdown: string;
    tags?: string[];
    linkedTradeIds?: string[];
    createdAt: number;
    updatedAt: number;
    [extra: string]: unknown;
}
export interface StatTrade extends TradeRecord {
    exitTime: number;
    netPnl: number;
}
export interface MaxDrawdown {
    amount: number;
    percent: number | null;
    peakEquity: number;
    troughEquity: number;
    peakTime: number | null;
    troughTime: number | null;
}
export interface StatsOptions {
    startingEquity?: number;
    timezone?: string;
    includeBreakevenInWinRate?: boolean;
}
export interface JournalStats {
    totalTrades: number;
    wins: number;
    losses: number;
    breakeven: number;
    winRate: number | null;
    grossProfit: number;
    grossLoss: number;
    netPnl: number;
    profitFactor: number | null;
    avgWin: number | null;
    avgLoss: number | null;
    payoffRatio: number | null;
    expectancy: number | null;
    averageR: number | null;
    totalR: number;
    rCount: number;
    maxDrawdown: MaxDrawdown | null;
    longestLosingStreak: number;
    currentLosingStreak: number;
    currentWinningStreak: number;
}
export type GroupDimension = 'symbol' | 'setup' | 'tag' | 'weekday' | 'month';
export interface GroupStat {
    key: string;
    label: string;
    stats: JournalStats;
}
export interface Collection<T extends {
    id: string;
}> {
    list(): Promise<T[]>;
    get(id: string): Promise<T | undefined>;
    upsert(entity: T): Promise<void>;
    delete(id: string): Promise<void>;
    clear(): Promise<void>;
}
export interface JournalRepository {
    trades: Collection<TradeRecord>;
    notes: Collection<ReviewNote>;
    executions: Collection<Execution>;
}
export declare class InMemoryRepository implements JournalRepository {
    trades: Collection<TradeRecord>;
    notes: Collection<ReviewNote>;
    executions: Collection<Execution>;
}
export declare class LocalStorageRepository implements JournalRepository {
    trades: Collection<TradeRecord>;
    notes: Collection<ReviewNote>;
    executions: Collection<Execution>;
    constructor(storage?: Storage, prefix?: string);
}
/** 把交易记录里已平仓且带净盈亏的记录转成统计用的 StatTrade。 */
export declare function toStatTradesFromRecords(records: readonly TradeRecord[]): StatTrade[];
export declare function computeStats(trades: readonly StatTrade[], options?: StatsOptions): JournalStats;
export declare function groupStats(trades: readonly StatTrade[], dimension: GroupDimension | string, options?: StatsOptions): GroupStat[];
export declare const BACKUP_SCHEMA_VERSION = 1;
export interface JournalBackup {
    schemaVersion: number;
    exportedAt: string;
    app?: string;
    trades: TradeRecord[];
    notes: ReviewNote[];
    executions: Execution[];
}
export declare class BackupError extends Error {
    constructor(message: string);
}
export declare function exportBackup(repo: JournalRepository, options?: {
    app?: string;
}): Promise<JournalBackup>;
export declare function serializeBackup(backup: JournalBackup): string;
export declare function parseBackup(text: string): JournalBackup;
export declare function importBackup(repo: JournalRepository, backup: JournalBackup, options?: {
    mode?: 'replace' | 'merge';
}): Promise<{
    trades: number;
    notes: number;
    executions: number;
}>;
export interface ReportOptions extends StatsOptions {
    title?: string;
    recentLimit?: number;
    includeNotes?: boolean;
    timezone?: string;
}
export declare function buildMarkdownReport(data: {
    trades: TradeRecord[];
    notes?: ReviewNote[];
}, options?: ReportOptions): string;
export declare function buildTradeNoteTemplate(trade: TradeRecord, timezone?: string): string;
