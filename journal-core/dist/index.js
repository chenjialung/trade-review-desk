/**
 * review-journal-core（重建版）
 * 原包源码在 2026-12-28 的磁盘事故中丢失；按复盘台实际用到的 API、模型与统计口径重建。
 * 纯 TypeScript、零运行时依赖，可被浏览器（Vite）与 Node 直接引用。
 */
function memoryCollection() {
    const map = new Map();
    return {
        async list() { return Array.from(map.values()).map((x) => ({ ...x })); },
        async get(id) { const v = map.get(id); return v ? { ...v } : undefined; },
        async upsert(entity) { map.set(entity.id, { ...entity }); },
        async delete(id) { map.delete(id); },
        async clear() { map.clear(); },
    };
}
export class InMemoryRepository {
    trades = memoryCollection();
    notes = memoryCollection();
    executions = memoryCollection();
}
function storageKey(prefix, name) { return `${prefix}${name}`; }
function readStorageList(storage, key) {
    try {
        const raw = storage.getItem(key);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        return [];
    }
}
export class LocalStorageRepository {
    trades;
    notes;
    executions;
    constructor(storage = localStorage, prefix = 'trade-review-desk:journal:') {
        const make = (name) => {
            const key = storageKey(prefix, name);
            return {
                async list() { return readStorageList(storage, key); },
                async get(id) { return readStorageList(storage, key).find((x) => x.id === id); },
                async upsert(entity) { const list = readStorageList(storage, key); const i = list.findIndex((x) => x.id === entity.id); if (i >= 0)
                    list[i] = entity;
                else
                    list.push(entity); storage.setItem(key, JSON.stringify(list)); },
                async delete(id) { storage.setItem(key, JSON.stringify(readStorageList(storage, key).filter((x) => x.id !== id))); },
                async clear() { storage.removeItem(key); },
            };
        };
        this.trades = make('trades');
        this.notes = make('notes');
        this.executions = make('executions');
    }
}
/* ───────────── 统计 ───────────── */
function finite(value) { return typeof value === 'number' && Number.isFinite(value); }
/** 把交易记录里已平仓且带净盈亏的记录转成统计用的 StatTrade。 */
export function toStatTradesFromRecords(records) {
    const out = [];
    for (const t of records) {
        if (!t || !finite(t.pnl) || !finite(t.exitTime))
            continue;
        const netPnl = t.pnl;
        const stat = { ...t, exitTime: t.exitTime, netPnl };
        if (!finite(stat.rMultiple) && finite(stat.riskAmount) && stat.riskAmount > 0) {
            stat.rMultiple = netPnl / stat.riskAmount;
        }
        out.push(stat);
    }
    return out;
}
export function computeStats(trades, options = {}) {
    const startingEquity = finite(options.startingEquity) ? options.startingEquity : 0;
    const list = trades.filter((t) => t && finite(t.netPnl));
    const ordered = list.slice().sort((a, b) => a.exitTime - b.exitTime || (a.entryTime ?? 0) - (b.entryTime ?? 0));
    const wins = list.filter((t) => t.netPnl > 0).length;
    const losses = list.filter((t) => t.netPnl < 0).length;
    const breakeven = list.filter((t) => t.netPnl === 0).length;
    const totalTrades = list.length;
    const denominator = losses + wins;
    const winRate = denominator > 0 ? wins / denominator : null;
    let grossProfit = 0, grossLoss = 0, netPnl = 0, totalR = 0, rCount = 0;
    for (const t of list) {
        netPnl += t.netPnl;
        if (t.netPnl > 0)
            grossProfit += t.netPnl;
        else if (t.netPnl < 0)
            grossLoss += t.netPnl;
        if (finite(t.rMultiple)) {
            totalR += t.rMultiple;
            rCount++;
        }
    }
    const avgWin = wins > 0 ? grossProfit / wins : null;
    const avgLoss = losses > 0 ? grossLoss / losses : null;
    const profitFactor = grossLoss < 0 ? grossProfit / Math.abs(grossLoss) : null;
    const payoffRatio = avgWin != null && avgLoss != null && avgLoss !== 0 ? avgWin / Math.abs(avgLoss) : null;
    const expectancy = winRate != null ? winRate * (avgWin ?? 0) - (1 - winRate) * Math.abs(avgLoss ?? 0) : null;
    const averageR = rCount > 0 ? totalR / rCount : null;
    // 最大回撤（已平仓口径，按平仓时间累计净盈亏）
    let equity = startingEquity, peak = startingEquity, maxAmount = 0, maxPercent = 0, peakEquityAtMax = startingEquity, troughAtMax = startingEquity, peakTime = null, troughTime = null, currentPeakTime = null;
    let prevEquity = startingEquity;
    let longestLosingStreak = 0, losingRun = 0, currentWinningStreak = 0;
    for (const t of ordered) {
        prevEquity = equity;
        equity += t.netPnl;
        if (equity > peak) {
            peak = equity;
            currentPeakTime = t.exitTime;
        }
        const dd = peak - equity;
        if (dd > maxAmount) {
            maxAmount = dd;
            maxPercent = peak > 0 ? dd / peak : 0;
            peakEquityAtMax = peak;
            troughAtMax = equity;
            troughTime = t.exitTime;
            peakTime = currentPeakTime;
        }
        if (t.netPnl < 0)
            losingRun++;
        else
            losingRun = 0;
        if (losingRun > longestLosingStreak)
            longestLosingStreak = losingRun;
        if (t.netPnl > 0)
            currentWinningStreak++;
        else if (t.netPnl < 0)
            currentWinningStreak = 0;
    }
    let currentLosingStreak = 0;
    for (let i = ordered.length - 1; i >= 0; i--) {
        if (ordered[i].netPnl < 0)
            currentLosingStreak++;
        else
            break;
    }
    void prevEquity;
    const maxDrawdown = totalTrades > 0 && maxAmount > 0
        ? { amount: maxAmount, percent: startingEquity > 0 || maxPercent > 0 ? maxPercent : 0, peakEquity: peakEquityAtMax, troughEquity: troughAtMax, peakTime, troughTime }
        : null;
    return { totalTrades, wins, losses, breakeven, winRate, grossProfit, grossLoss, netPnl, profitFactor, avgWin, avgLoss, payoffRatio, expectancy, averageR, totalR, rCount, maxDrawdown, longestLosingStreak, currentLosingStreak, currentWinningStreak };
}
const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const WEEKDAY_ORDER = { 周一: 1, 周二: 2, 周三: 3, 周四: 4, 周五: 5, 周六: 6, 周日: 7 };
function weekdayIndex(ms, timeZone) {
    try {
        const short = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(new Date(ms));
        const map = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        if (short in map)
            return map[short];
    }
    catch { /* ignore */ }
    return new Date(ms).getDay();
}
function monthKey(ms, timeZone) {
    try {
        const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(new Date(ms));
        const y = parts.find((p) => p.type === 'year')?.value || '';
        const m = parts.find((p) => p.type === 'month')?.value || '';
        if (y && m)
            return `${y}-${m}`;
    }
    catch { /* ignore */ }
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
export function groupStats(trades, dimension, options = {}) {
    const timeZone = options.timezone || 'Asia/Shanghai';
    const groups = new Map();
    for (const t of trades) {
        let key = '';
        let label = '';
        if (dimension === 'symbol') {
            key = String(t.symbol || '未知');
            label = key;
        }
        else if (dimension === 'setup') {
            key = String(t.setup || '');
            label = key || '（未填写）';
        }
        else if (dimension === 'tag') {
            const tag = Array.isArray(t.tags) ? String(t.tags[0] || '') : '';
            key = tag;
            label = tag || '（无标签）';
        }
        else if (dimension === 'weekday') {
            const idx = weekdayIndex(t.exitTime, timeZone);
            key = String(idx);
            label = WEEKDAY_LABELS[idx] || '未知';
        }
        else if (dimension === 'month') {
            key = monthKey(t.exitTime, timeZone);
            label = key;
        }
        else {
            key = String(t[dimension] ?? '');
            label = key || '（未填写）';
        }
        const existing = groups.get(key);
        if (existing)
            existing.items.push(t);
        else
            groups.set(key, { label, items: [t] });
    }
    const out = Array.from(groups.entries()).map(([key, g]) => ({ key, label: g.label, stats: computeStats(g.items, options) }));
    if (dimension === 'weekday')
        out.sort((a, b) => (WEEKDAY_ORDER[a.label] || 99) - (WEEKDAY_ORDER[b.label] || 99));
    else if (dimension === 'month')
        out.sort((a, b) => a.key.localeCompare(b.key));
    else
        out.sort((a, b) => b.stats.totalTrades - a.stats.totalTrades || b.stats.netPnl - a.stats.netPnl || a.label.localeCompare(b.label));
    return out;
}
/* ───────────── 备份 ───────────── */
export const BACKUP_SCHEMA_VERSION = 1;
export class BackupError extends Error {
    constructor(message) { super(message); this.name = 'BackupError'; }
}
export async function exportBackup(repo, options = {}) {
    const [trades, notes, executions] = await Promise.all([repo.trades.list(), repo.notes.list(), repo.executions.list()]);
    return { schemaVersion: BACKUP_SCHEMA_VERSION, exportedAt: new Date().toISOString(), app: options.app, trades, notes, executions };
}
export function serializeBackup(backup) { return JSON.stringify(backup, null, 2); }
export function parseBackup(text) {
    let raw;
    try {
        raw = JSON.parse(String(text ?? ''));
    }
    catch {
        throw new BackupError('备份文件不是有效的 JSON');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        throw new BackupError('备份文件结构不正确');
    const obj = raw;
    if (typeof obj.schemaVersion !== 'number')
        throw new BackupError('备份文件缺少 schemaVersion');
    if (obj.schemaVersion !== BACKUP_SCHEMA_VERSION)
        throw new BackupError(`不支持的备份版本：${String(obj.schemaVersion)}（当前支持 ${BACKUP_SCHEMA_VERSION}）`);
    if (!Array.isArray(obj.trades) || !Array.isArray(obj.notes))
        throw new BackupError('备份文件缺少交易或笔记数据');
    const executions = Array.isArray(obj.executions) ? obj.executions : [];
    return { schemaVersion: obj.schemaVersion, exportedAt: String(obj.exportedAt || new Date().toISOString()), app: typeof obj.app === 'string' ? obj.app : undefined, trades: obj.trades, notes: obj.notes, executions: executions };
}
export async function importBackup(repo, backup, options = {}) {
    const mode = options.mode === 'merge' ? 'merge' : 'replace';
    if (mode === 'replace') {
        await Promise.all([repo.trades.clear(), repo.notes.clear(), repo.executions.clear()]);
    }
    for (const t of backup.trades || [])
        if (t && t.id)
            await repo.trades.upsert(t);
    for (const n of backup.notes || [])
        if (n && n.id)
            await repo.notes.upsert(n);
    for (const e of backup.executions || [])
        if (e && e.id)
            await repo.executions.upsert(e);
    return { trades: (backup.trades || []).length, notes: (backup.notes || []).length, executions: (backup.executions || []).length };
}
function fmtSigned(value, digits = 2) {
    if (!finite(value))
        return '—';
    return `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;
}
function fmtPct(value, digits = 1) {
    if (!finite(value))
        return '—';
    return `${(value * 100).toFixed(digits)}%`;
}
function fmtDate(ms, timeZone = 'Asia/Shanghai') {
    try {
        return new Intl.DateTimeFormat('zh-CN', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms));
    }
    catch {
        return new Date(ms).toLocaleString();
    }
}
export function buildMarkdownReport(data, options = {}) {
    const trades = data.trades || [];
    const notes = data.notes || [];
    const startingEquity = options.startingEquity ?? 10000;
    const timeZone = options.timezone || 'Asia/Shanghai';
    const statTrades = toStatTradesFromRecords(trades).slice().sort((a, b) => b.exitTime - a.exitTime);
    const s = computeStats(statTrades, { startingEquity, timezone: timeZone });
    const lines = [];
    lines.push(`# ${options.title || '复盘台 · 交易复盘报告'}`, '');
    lines.push(`- 生成时间：${fmtDate(Date.now(), timeZone)}`);
    lines.push(`- 交易记录：${trades.length} 笔（已平仓 ${s.totalTrades} 笔） · 复盘笔记：${notes.length} 篇`);
    if (statTrades.length > 0) {
        const newest = fmtDate(Math.max(...statTrades.map((t) => t.exitTime)), timeZone);
        const oldest = fmtDate(Math.min(...statTrades.map((t) => t.exitTime)), timeZone);
        lines.push(`- 时间范围：${oldest} — ${newest}`);
    }
    lines.push('', '## 总体统计', '');
    lines.push('| 指标 | 数值 |', '| --- | --- |');
    lines.push(`| 已平仓交易 | ${s.totalTrades}（盈 ${s.wins} / 亏 ${s.losses} / 平 ${s.breakeven}） |`);
    lines.push(`| 胜率 | ${fmtPct(s.winRate)} |`);
    lines.push(`| 净盈亏 | ${fmtSigned(s.netPnl)}（毛利 ${fmtSigned(s.grossProfit)}，毛损 ${fmtSigned(s.grossLoss)}） |`);
    lines.push(`| 盈亏比 | ${s.payoffRatio == null ? '—' : s.payoffRatio.toFixed(2)}（平均盈利 ${fmtSigned(s.avgWin)}，平均亏损 ${fmtSigned(s.avgLoss)}） |`);
    lines.push(`| Profit Factor | ${s.profitFactor == null ? '—' : s.profitFactor.toFixed(2)} |`);
    lines.push(`| 期望值/笔 | ${fmtSigned(s.expectancy)} |`);
    lines.push(`| 平均 R | ${s.averageR == null ? '—' : s.averageR.toFixed(2) + 'R'}（总 ${s.totalR.toFixed(2)}R，${s.rCount} 笔带风险） |`);
    lines.push(`| 最大回撤 | ${s.maxDrawdown ? fmtSigned(-s.maxDrawdown.amount) + (s.maxDrawdown.percent != null ? `（${fmtPct(s.maxDrawdown.percent)}）` : '') : '—'} |`);
    lines.push(`| 最长连亏 | ${s.longestLosingStreak} 笔 |`);
    lines.push('', '> 口径：只统计已平仓且填写了净盈亏的交易；胜率 = 盈利 ÷（盈利 + 亏损），持平不计入分母；最大回撤按平仓时间累计已平仓权益（起始权益 ' + startingEquity.toLocaleString() + '）。', '');
    const bySymbol = groupStats(statTrades, 'symbol', { startingEquity, timezone: timeZone });
    if (bySymbol.length > 0) {
        lines.push('## 分品种统计', '', '| 品种 | 交易数 | 胜率 | 净盈亏 | 期望值 | Profit Factor | 平均 R |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
        for (const g of bySymbol) {
            const st = g.stats;
            lines.push(`| ${g.label} | ${st.totalTrades} | ${fmtPct(st.winRate)} | ${fmtSigned(st.netPnl)} | ${fmtSigned(st.expectancy)} | ${st.profitFactor == null ? '—' : st.profitFactor.toFixed(2)} | ${st.averageR == null ? '—' : st.averageR.toFixed(2) + 'R'} |`);
        }
        lines.push('');
    }
    const recentLimit = options.recentLimit ?? 30;
    const recent = statTrades.slice(0, recentLimit);
    if (recent.length > 0) {
        lines.push(`## 最近交易（最多 ${recentLimit} 笔）`, '', '| 平仓时间 | 品种 | 方向 | 入场 | 出场 | 盈亏 | R | 策略/形态 |', '| --- | --- | --- | ---: | ---: | ---: | ---: | --- |');
        for (const t of recent) {
            lines.push(`| ${fmtDate(t.exitTime, timeZone)} | ${t.symbol || ''} | ${t.direction === 'short' ? '空' : '多'} | ${t.entryPrice ?? '—'} | ${t.exitPrice ?? '—'} | ${fmtSigned(t.netPnl)} | ${finite(t.rMultiple) ? t.rMultiple.toFixed(2) + 'R' : '—'} | ${t.setup || ''} |`);
        }
        lines.push('');
    }
    if (options.includeNotes !== false && notes.length > 0) {
        lines.push('## 复盘笔记', '');
        for (const n of notes) {
            lines.push(`### ${n.date || ''} ${n.title || ''}`.trim(), '', n.contentMarkdown || '', '');
        }
    }
    return lines.join('\n');
}
export function buildTradeNoteTemplate(trade, timezone = 'Asia/Shanghai') {
    const side = trade.direction === 'short' ? '做空' : '做多';
    return [
        `# ${trade.symbol || ''} ${side} 复盘 · ${trade.entryTime ? fmtDate(trade.entryTime, timezone) : ''}`,
        '',
        `- 品种：${trade.symbol || ''}`,
        `- 方向：${side}`,
        `- 入场：${trade.entryPrice ?? '—'}　出场：${trade.exitPrice ?? '—'}　止损：${trade.stopPrice ?? '—'}`,
        `- 盈亏：${trade.pnl ?? '—'}　R 倍数：${trade.rMultiple ?? '—'}`,
        `- 策略/形态：${trade.setup || ''}`,
        '',
        '## 计划', '',
        '## 执行', '',
        '## 结果', '',
        '## 做对了什么', '',
        '## 做错了什么', '',
        '## 下次改进', '',
    ].join('\n');
}
