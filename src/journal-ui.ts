import { INSTRUMENTS, INSTRUMENT_MAP } from './config';
import {
  backupToJson,
  buildReportForTrades,
  filterTrades,
  fmtNum,
  fmtPct,
  fmtSigned,
  fmtTime,
  fromInputTime,
  getJournalRepository,
  groupStats,
  h,
  id,
  importSyncedRows,
  instrumentOptions,
  makeTemplate,
  numOrNull,
  ocrScreenshot,
  rawNum,
  restoreFromJson,
  sortTradesDesc,
  statsForTrades,
  symbolMeta,
  syncMt5Deals,
  toInputTime,
  toStatTradesFromRecords,
  toStatTradesForStats,
  todayIso,
  type ReviewNote,
  type SyncedRow,
  type TradeFilter,
  type TradeRecord,
  type TradeRecordEx,
} from './journal';

type TabId = 'overview' | 'trades' | 'notes' | 'report';

interface JournalState {
  open: boolean;
  tab: TabId;
  trades: TradeRecordEx[];
  notes: ReviewNote[];
  filter: TradeFilter;
  editingTradeId: string | null;
  editingNoteId: string | null;
  activeNoteId: string | null;
  groupBy: 'symbol' | 'setup' | 'weekday';
}

/** 点「定位」时由图表接管：跳到该笔交易的入场位置并叠加进出场线 */
let tradeJumpHandler: ((trade: TradeRecordEx, replay: boolean) => void) | null = null;

export function setTradeJumpHandler(handler: ((trade: TradeRecordEx, replay: boolean) => void) | null): void {
  tradeJumpHandler = handler;
}

const state: JournalState = {
  open: false,
  tab: 'overview',
  trades: [],
  notes: [],
  filter: { symbol: '', setup: '' },
  editingTradeId: null,
  editingNoteId: null,
  activeNoteId: null,
  groupBy: 'setup',
};

const SYMBOLS = INSTRUMENTS.map((d) => d.id as string);
const SYMBOL_OPTIONS = `${INSTRUMENTS.map((d) => `<option value="${d.id}">${d.name} · ${d.id}</option>`).join('')}<option value="CUSTOM">其他（手动输入）</option>`;

function $(idValue: string): HTMLElement {
  return document.getElementById(idValue) as HTMLElement;
}

function toast(message: string, kind: 'info' | 'success' | 'warn' | 'error' = 'info', duration = 3000): void {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  root.appendChild(el);
  window.setTimeout(() => {
    el.classList.add('out');
    window.setTimeout(() => el.remove(), 260);
  }, duration);
}

const esc = h;

/* ───────────────────────── 数据加载 ───────────────────────── */

async function reloadJournal(): Promise<void> {
  const repo = getJournalRepository();
  try {
    const [trades, notes] = await Promise.all([repo.trades.list(), repo.notes.list()]);
    state.trades = sortTradesDesc(trades) as TradeRecordEx[];
    state.notes = notes.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch (error) {
    toast(`读取交易日志失败：${error instanceof Error ? error.message : String(error)}`, 'error', 4200);
  }
}

/* ───────────────────────── 打开 / 关闭弹窗 ───────────────────────── */

export async function openJournal(): Promise<void> {
  state.open = true;
  await reloadJournal();
  renderJournal();
}

export function closeJournal(): void {
  state.open = false;
  const root = document.getElementById('journal-root');
  if (root) root.innerHTML = '';
  document.removeEventListener('keydown', onJournalKeydown);
}

export function isJournalOpen(): boolean {
  return state.open;
}

/** 从画图界面快捷新建一条交易日志（成交价取当前图表可见区域最新），并打开日志弹窗。 */
export function quickAddTrade(symbol: string, price: number | null, intervalLabel: string): void {
  void (async () => {
    try {
      state.editingTradeId = null;
      state.tab = 'trades';
      await reloadJournal();
      if (!state.open) {
        state.open = true;
        renderJournal();
        document.addEventListener('keydown', onJournalKeydown);
      } else {
        renderJournal();
      }
      // renderJournal 完成后 DOM 已存在，再打开交易表单（表单在 body 上的独立 modal）
      openTradeModal(null);
      const symSel = document.getElementById('jt-symbol') as HTMLSelectElement | null;
      if (symSel) {
        symSel.value = symbol;
        syncCustomSymbolField();
      }
      const priceInput = document.getElementById('jt-entry') as HTMLInputElement | null;
      if (priceInput && price != null && Number.isFinite(price)) {
        priceInput.value = price.toFixed(symbol === 'EURUSD' ? 5 : symbol === 'USDJPY' ? 3 : 2);
      }
      const timeInput = document.getElementById('jt-entry-time') as HTMLInputElement | null;
      if (timeInput) timeInput.value = toInputTime(Date.now());
      const ctx = document.getElementById('jt-context');
      if (ctx) {
        const def = (INSTRUMENTS.find((d) => d.id === symbol)) ?? null;
        ctx.textContent = `来自图表：${def ? def.name : symbol} · ${intervalLabel}`;
        ctx.style.display = '';
      }
    } catch (error) {
      toast(`无法打开交易表单：${error instanceof Error ? error.message : String(error)}`, 'error', 3000);
    }
  })();
}

function onJournalKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && state.open && !document.querySelector('.j-modal')) {
    event.preventDefault();
    closeJournal();
  }
}

/* ───────────────────────── 主渲染 ───────────────────────── */

function renderJournal(): void {
  const root = $('journal-root');
  if (!root) return;
  const tabs: { id: TabId; label: string; count?: number }[] = [
    { id: 'overview', label: '总览与统计' },
    { id: 'trades', label: '交易日志', count: state.trades.length },
    { id: 'notes', label: '复盘笔记', count: state.notes.length },
    { id: 'report', label: '复盘报告' },
  ];
  root.innerHTML = `
    <div class="j-backdrop" data-j-close="1">
      <div class="j-shell" role="dialog" aria-modal="true" aria-label="交易日志与复盘笔记">
        <div class="j-head">
          <div class="j-title">
            <span class="j-title-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4.5h11A2.5 2.5 0 0118.5 7v13H7.5A2.5 2.5 0 015 17.5z" /><path d="M5 17.5A2.5 2.5 0 017.5 15h11" /></svg>
            </span>
            <div>
              <div class="j-title-main">交易日志与复盘笔记</div>
              <div class="j-title-sub">本机 SQLite 保存 · 自动统计胜率 / 盈亏比 / 期望 / 最大回撤 · 支持备份</div>
            </div>
          </div>
          <div class="j-head-actions">
            <button class="j-btn j-btn-ghost" type="button" id="j-sync-mt5" title="从本机 MT5 读取最近 30 天已平仓成交，自动写入日志（只读 MT5，不下单）">⟳ 同步 MT5 成交</button>
            <button class="j-btn j-btn-ghost" type="button" id="j-ocr" title="选择币安“历史成交”截图，本地离线识别后由你确认再入库">🖼 识别币安截图</button>
            <input type="file" id="j-ocr-file" accept="image/*" style="display:none" />
            <button class="j-btn j-btn-ghost" type="button" id="j-add-trade">＋ 记一笔交易</button>
            <button class="j-btn j-btn-ghost" type="button" id="j-add-note">＋ 写复盘笔记</button>
            <button class="j-btn j-btn-ghost" type="button" id="j-export-backup" title="导出全部交易与笔记为 JSON 备份">导出备份</button>
            <button class="j-btn j-btn-ghost" type="button" id="j-import-backup" title="从 JSON 备份恢复">导入备份</button>
            <input type="file" id="j-import-file" accept=".json,application/json" style="display:none" />
            <button class="j-close" type="button" data-j-close="1" title="关闭（Esc）">✕</button>
          </div>
        </div>
        <div class="j-tabs" role="tablist">
          ${tabs.map((t) => `<button type="button" class="j-tab${state.tab === t.id ? ' active' : ''}" data-j-tab="${t.id}" role="tab" aria-selected="${state.tab === t.id}">${esc(t.label)}${t.count != null ? `<span class="j-tab-count">${t.count}</span>` : ''}</button>`).join('')}
        </div>
        <div class="j-body" id="j-body"></div>
      </div>
    </div>`;

  // 点击遮罩关闭
  root.querySelectorAll<HTMLElement>('[data-j-close]').forEach((el) => {
    el.addEventListener('click', (event) => {
      if (event.target === el) closeJournal();
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-j-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tab = btn.dataset.jTab as TabId;
      renderJournal();
    });
  });
  $('j-add-trade')?.addEventListener('click', () => openTradeModal(null));
  $('j-add-note')?.addEventListener('click', () => openNoteModal(null));
  $('j-sync-mt5')?.addEventListener('click', () => void handleSyncMt5());
  const ocrInput = document.getElementById('j-ocr-file') as HTMLInputElement | null;
  $('j-ocr')?.addEventListener('click', () => ocrInput?.click());
  ocrInput?.addEventListener('change', () => void handleOcrFile(ocrInput));
  $('j-export-backup')?.addEventListener('click', () => void handleExportBackup());
  const importInput = document.getElementById('j-import-file') as HTMLInputElement | null;
  $('j-import-backup')?.addEventListener('click', () => importInput?.click());
  importInput?.addEventListener('change', () => void handleImportBackup(importInput));

  renderTabBody();
}

function renderTabBody(): void {
  const body = $('j-body');
  if (!body) return;
  if (state.tab === 'overview') body.innerHTML = renderOverview();
  else if (state.tab === 'trades') body.innerHTML = renderTrades();
  else if (state.tab === 'notes') body.innerHTML = renderNotes();
  else body.innerHTML = renderReport();

  if (state.tab === 'trades') bindTradeFilters();
  if (state.tab === 'notes') bindNoteEvents();
  if (state.tab === 'report') bindReportEvents();
  if (state.tab === 'overview') bindOverviewEvents();
}

/* ───────────────────────── 统计卡片组件 ───────────────────────── */

function statCards(trades: TradeRecord[]): string {
  const s = statsForTrades(trades);
  const cards: { label: string; value: string; cls?: string; sub?: string }[] = [
    { label: '已平仓交易', value: String(s.totalTrades), sub: `盈 ${s.wins} · 亏 ${s.losses} · 平 ${s.breakeven}` },
    { label: '胜率', value: fmtPct(s.winRate, 1), sub: '持平不计入分母' },
    { label: '净盈亏', value: fmtSigned(s.netPnl), cls: s.netPnl > 0 ? 'pos' : s.netPnl < 0 ? 'neg' : '', sub: `盈利 ${fmtNum(s.grossProfit)} · 亏损 ${fmtNum(Math.abs(s.grossLoss))}` },
    { label: '盈亏比', value: s.payoffRatio == null ? '—' : fmtNum(s.payoffRatio, 2), sub: `平均盈利 ${fmtNum(s.avgWin)} / 平均亏损 ${fmtNum(s.avgLoss == null ? null : Math.abs(s.avgLoss))}` },
    { label: 'Profit Factor', value: s.profitFactor == null ? '—' : fmtNum(s.profitFactor, 2), sub: '毛利 ÷ 毛损' },
    { label: '期望值 / 笔', value: fmtSigned(s.expectancy), cls: s.expectancy != null && s.expectancy > 0 ? 'pos' : s.expectancy != null && s.expectancy < 0 ? 'neg' : '' },
    { label: '平均 R', value: s.averageR == null ? '—' : `${fmtNum(s.averageR, 2)}R`, sub: `总 ${fmtNum(s.totalR, 2)}R（${s.rCount} 笔带风险/R）` },
    { label: '最大回撤', value: s.maxDrawdown ? fmtSigned(-s.maxDrawdown.amount) : '—', cls: 'neg', sub: s.maxDrawdown?.percent != null ? `${fmtPct(s.maxDrawdown.percent, 1)}（起始权益 10,000）` : '已平仓权益口径' },
    { label: '最长连亏', value: `${s.longestLosingStreak} 笔`, sub: `当前连亏 ${s.currentLosingStreak} / 当前连胜 ${s.currentWinningStreak}` },
  ];
  return `<div class="j-stats">${cards
    .map((c) => `<div class="j-stat${c.cls ? ' ' + c.cls : ''}"><div class="j-stat-label">${esc(c.label)}</div><div class="j-stat-value">${esc(c.value)}</div>${c.sub ? `<div class="j-stat-sub">${esc(c.sub)}</div>` : ''}</div>`)
    .join('')}</div>`;
}

function equitySvg(trades: TradeRecord[], startingEquity = 10000): string {
  const closed = toStatTradesFromRecords(trades);
  if (closed.length === 0) return '';
  const ordered = closed.slice().sort((a, b) => a.exitTime - b.exitTime);
  const points: { x: number; y: number; equity: number }[] = [];
  let eq = startingEquity;
  let min = startingEquity;
  let max = startingEquity;
  ordered.forEach((t, i) => {
    eq += t.netPnl;
    min = Math.min(min, eq);
    max = Math.max(max, eq);
    points.push({ x: i, y: eq, equity: eq });
  });
  const W = 720;
  const H = 170;
  const padL = 56;
  const padR = 14;
  const padT = 12;
  const padB = 20;
  const span = Math.max(1, max - min);
  const sx = (i: number) => padL + (ordered.length === 1 ? (W - padL - padR) / 2 : (i / (ordered.length - 1)) * (W - padL - padR));
  const sy = (v: number) => padT + (1 - (v - min) / span) * (H - padT - padB);
  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${sx(p.x).toFixed(1)},${sy(p.y).toFixed(1)}`).join(' ');
  const area = `${path} L${sx(points[points.length - 1]!.x).toFixed(1)},${H - padB} L${sx(points[0]!.x).toFixed(1)},${H - padB} Z`;
  const last = points[points.length - 1]!;
  const lastColor = last.equity >= startingEquity ? '#26a69a' : '#ef5350';
  const zeroY = sy(startingEquity);
  const firstTime = fmtTime(ordered[0]!.exitTime, false);
  const lastTime = fmtTime(ordered[ordered.length - 1]!.exitTime, false);
  return `<div class="j-chart">
    <div class="j-chart-title">已平仓权益曲线 <span>起始 ${startingEquity.toLocaleString()} · 共 ${ordered.length} 笔 · 期末 ${last.equity.toFixed(2)}</span></div>
    <svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" preserveAspectRatio="none" role="img" aria-label="权益曲线">
      <defs><linearGradient id="jEqFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${lastColor}" stop-opacity="0.28"/><stop offset="1" stop-color="${lastColor}" stop-opacity="0.02"/></linearGradient></defs>
      <line x1="${padL}" y1="${zeroY}" x2="${W - padR}" y2="${zeroY}" stroke="#39435a" stroke-dasharray="4 4" stroke-width="1"/>
      <text x="${padL - 8}" y="${Math.max(12, zeroY + 3)}" text-anchor="end" fill="#66708a" font-size="10">${startingEquity}</text>
      <text x="${padL - 8}" y="${padT + 9}" text-anchor="end" fill="#66708a" font-size="10">${max.toFixed(0)}</text>
      <text x="${padL - 8}" y="${H - padB}" text-anchor="end" fill="#66708a" font-size="10">${min.toFixed(0)}</text>
      <path d="${area}" fill="url(#jEqFill)"/>
      <path d="${path}" fill="none" stroke="${lastColor}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${sx(last.x).toFixed(1)}" cy="${sy(last.y).toFixed(1)}" r="3.2" fill="${lastColor}" stroke="#151a24" stroke-width="1.5"/>
      <text x="${padL}" y="${H - 5}" fill="#66708a" font-size="10">${firstTime}</text>
      <text x="${W - padR}" y="${H - 5}" text-anchor="end" fill="#66708a" font-size="10">${lastTime}</text>
    </svg>
  </div>`;
}

/* ───────────────────────── 总览 tab ───────────────────────── */

function renderOverview(): string {
  if (state.trades.length === 0 && state.notes.length === 0) {
    return `<div class="j-empty">
      <div class="j-empty-icon">📒</div>
      <h3>还没有交易记录</h3>
      <p>点右上角「＋ 记一笔交易」，把每次按阿布体系做的单子记下来（品种、方向、入场/出场价、止损、盈亏、风险金额、形态/策略）。<br/>系统会自动算胜率、盈亏比、期望值、Profit Factor、平均 R 与最大回撤，并按品种、策略、星期分组。</p>
      <div class="j-empty-actions"><button class="j-btn j-btn-primary" type="button" data-j-quick="trade">记第一笔交易</button><button class="j-btn j-btn-ghost" type="button" data-j-quick="note">写第一篇复盘笔记</button></div>
      <p class="j-empty-hint">交易日志保存在本机 <code>userdata/交易复盘.db</code>（SQLite），可用右上角「导出备份」定期另存一份 JSON。</p>
    </div>`;
  }
  const s = statsForTrades(state.trades);
  const dim: 'symbol' | 'setup' | 'weekday' = state.groupBy;
  const groups = groupStats(toStatTradesForStats(state.trades), dim, { startingEquity: 10000 });
  const closed = toStatTradesFromRecords(state.trades).length;
  return `
    <div class="j-section">
      ${statCards(state.trades)}
      <p class="j-note-line">统计口径：只统计已平仓且填写了净盈亏的交易；胜率 = 盈利笔数 ÷（盈利 + 亏损）；盈亏比 = 平均盈利 ÷ |平均亏损|；期望值 = 胜率×平均盈利 − 败率×|平均亏损|；最大回撤按已平仓交易平仓时间顺序累计权益（起始 10,000）计算。R 仅统计填写了风险金额或 R 倍数的交易。<span class="j-muted">当前已平仓 ${closed} 笔。</span></p>
    </div>
    ${equitySvg(state.trades)}
    <div class="j-section">
      <div class="j-section-head">
        <div class="j-section-title">分组统计</div>
        <div class="j-seg" role="tablist" aria-label="分组维度">
          <button type="button" class="j-seg-btn${dim === 'symbol' ? ' active' : ''}" data-j-group="symbol">按品种</button>
          <button type="button" class="j-seg-btn${dim === 'setup' ? ' active' : ''}" data-j-group="setup">按策略 / 形态</button>
          <button type="button" class="j-seg-btn${dim === 'weekday' ? ' active' : ''}" data-j-group="weekday">按星期</button>
        </div>
      </div>
      ${groups.length === 0
        ? '<div class="j-muted j-pad">暂无数据</div>'
        : `<div class="j-table-wrap"><table class="j-table">
            <thead><tr><th>分组</th><th class="num">交易数</th><th class="num">胜率</th><th class="num">净盈亏</th><th class="num">日均/笔期望</th><th class="num">Profit Factor</th><th class="num">平均 R</th><th class="num">最大回撤</th></tr></thead>
            <tbody>${groups.map((g) => {
              const gs = g.stats;
              return `<tr>
                <td>${esc(g.label)}</td>
                <td class="num">${gs.totalTrades}</td>
                <td class="num">${fmtPct(gs.winRate)}</td>
                <td class="num ${gs.netPnl > 0 ? 'pos' : gs.netPnl < 0 ? 'neg' : ''}">${fmtSigned(gs.netPnl)}</td>
                <td class="num">${fmtSigned(gs.expectancy)}</td>
                <td class="num">${gs.profitFactor == null ? '—' : fmtNum(gs.profitFactor, 2)}</td>
                <td class="num">${gs.averageR == null ? '—' : fmtNum(gs.averageR, 2) + 'R'}</td>
                <td class="num neg">${gs.maxDrawdown ? fmtSigned(-gs.maxDrawdown.amount) : '—'}</td>
              </tr>`;
            }).join('')}</tbody>
          </table></div>`}
    </div>`;
}

function bindOverviewEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('[data-j-group]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.groupBy = btn.dataset.jGroup as typeof state.groupBy;
      renderTabBody();
    });
  });
  document.querySelectorAll<HTMLButtonElement>('[data-j-quick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.jQuick === 'note') openNoteModal(null);
      else openTradeModal(null);
    });
  });
}

/* ───────────────────────── 交易日志 tab ───────────────────────── */

function renderTrades(): string {
  const setups = [...new Set(state.trades.map((t) => t.setup).filter((v): v is string => !!v))].sort();
  const filtered = filterTrades(state.trades, state.filter);
  const rows = filtered.map((t) => {
    const meta = symbolMeta(t.symbol);
    const dirText = t.direction === 'long' ? '多' : '空';
    const dirCls = t.direction === 'long' ? 'pos' : 'neg';
    const closed = t.exitTime !== undefined && t.pnl !== undefined;
    const pnlCls = t.pnl == null ? '' : t.pnl > 0 ? 'pos' : t.pnl < 0 ? 'neg' : '';
    const rText = t.rMultiple != null ? `${fmtNum(t.rMultiple, 2)}R` : t.riskAmount != null && t.pnl != null && t.riskAmount > 0 ? `${fmtNum(t.pnl / t.riskAmount, 2)}R` : '—';
    const sourceBadge = t.platform === 'MT5' ? '<span class="j-tag j-tag-dim">MT5</span>'
      : t.platform === '币安' ? '<span class="j-tag j-tag-dim">币安</span>' : '';
    const extraTags = [
      t.exitReason ? `<span class="j-tag j-tag-dim">出场：${esc(t.exitReason)}</span>` : '',
      t.compliant ? `<span class="j-tag ${t.compliant === '符合' ? 'j-tag-ok' : 'j-tag-bad'}">${esc(t.compliant)}</span>` : '',
      t.suspect ? '<span class="j-tag j-tag-bad" title="|R|>8，止损可能识别错了，已排除出 R 统计">R 可疑</span>' : '',
      t.mode === '模拟' ? '<span class="j-tag j-tag-dim">模拟</span>' : '',
    ].join('');
    return `<tr data-j-row="${esc(t.id)}">
      <td><span class="j-sym"><span class="j-sym-dot" style="background:${meta.color}">${esc(meta.glyph)}</span>${esc(meta.name)}<span class="j-code">${esc(t.symbol)}</span></span>${sourceBadge}</td>
      <td class="${dirCls} b">${dirText}</td>
      <td class="j-time">${fmtTime(t.entryTime)} → ${closed ? fmtTime(t.exitTime) : '<span class="j-open">持仓中</span>'}</td>
      <td class="num">${fmtNum(t.entryPrice, t.symbol === 'EURUSD' ? 5 : t.symbol === 'USDJPY' ? 3 : 2)}${t.exitPrice != null ? ` → ${fmtNum(t.exitPrice, t.symbol === 'EURUSD' ? 5 : t.symbol === 'USDJPY' ? 3 : 2)}` : ''}</td>
      <td class="num">${t.stopPrice != null ? fmtNum(t.stopPrice, t.symbol === 'EURUSD' ? 5 : t.symbol === 'USDJPY' ? 3 : 2) : '—'}</td>
      <td class="num ${pnlCls} b">${t.pnl == null ? '—' : fmtSigned(t.pnl)}${t.fee != null && t.fee !== 0 ? `<span class="j-sub">费 ${fmtNum(Math.abs(t.fee), 2)}</span>` : ''}</td>
      <td class="num">${rText}</td>
      <td>${t.setup ? `<span class="j-tag">${esc(t.setup)}</span>` : '<span class="j-muted">—</span>'}${(t.tags ?? []).map((tag) => `<span class="j-tag j-tag-dim">${esc(tag)}</span>`).join('')}${extraTags}</td>
      <td class="j-actions">
        <button type="button" class="j-icon-btn" data-j-jump-trade="${esc(t.id)}" title="在图表上定位这笔交易">⌖</button>
        <button type="button" class="j-icon-btn" data-j-replay-trade="${esc(t.id)}" title="从这笔交易入场前开始回放">▶</button>
        <button type="button" class="j-icon-btn" data-j-edit-trade="${esc(t.id)}" title="编辑">✎</button>
        <button type="button" class="j-icon-btn danger" data-j-del-trade="${esc(t.id)}" title="删除">✕</button>
      </td>
    </tr>`;
  }).join('');

  return `
    <div class="j-toolbar">
      <div class="j-filters">
        <select id="jf-symbol" class="j-select" title="按品种筛选">
          <option value="">全部品种</option>${SYMBOL_OPTIONS.replace('<option value="CUSTOM">其他（手动输入）</option>', '')}
        </select>
        <select id="jf-setup" class="j-select" title="按策略/形态筛选">
          <option value="">全部策略/形态</option>${setups.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('')}
        </select>
        <input type="date" id="jf-from" class="j-input j-date" title="起始日期（平仓日，北京时间）" value="${esc(state.filter.from ?? '')}" />
        <span class="j-muted">至</span>
        <input type="date" id="jf-to" class="j-input j-date" title="结束日期（平仓日，北京时间）" value="${esc(state.filter.to ?? '')}" />
      </div>
      <div class="j-toolbar-right">
        <span class="j-count">共 <b>${filtered.length}</b> 笔${filtered.length !== state.trades.length ? `（全部 ${state.trades.length}）` : ''}</span>
        <button class="j-btn j-btn-ghost" type="button" id="j-trades-sync" title="从本机 MT5 同步最近 30 天已平仓成交">⟳ 同步 MT5</button>
        <button class="j-btn j-btn-primary" type="button" id="j-trades-add">＋ 记一笔交易</button>
      </div>
    </div>
    ${filtered.length === 0
      ? `<div class="j-empty j-empty-sm"><div class="j-empty-icon">📒</div><h3>${state.trades.length === 0 ? '还没有交易记录' : '没有符合筛选条件的交易'}</h3><p>${state.trades.length === 0 ? '点「⟳ 同步 MT5」自动拉取已平仓成交，或点「＋ 记一笔交易」手动记录。' : '试试清除筛选条件，或新增一笔交易。'}</p></div>`
      : `<div class="j-table-wrap"><table class="j-table j-trades-table">
          <thead><tr><th>品种</th><th>方向</th><th>入场 → 出场时间（北京时间）</th><th class="num">入场 → 出场价</th><th class="num">止损</th><th class="num">净盈亏</th><th class="num">R</th><th>策略 / 标签</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`}`;
}

function bindTradeFilters(): void {
  const sym = document.getElementById('jf-symbol') as HTMLSelectElement | null;
  const setup = document.getElementById('jf-setup') as HTMLSelectElement | null;
  if (sym) {
    sym.value = state.filter.symbol ?? '';
    sym.addEventListener('change', () => { state.filter.symbol = sym.value as typeof state.filter.symbol; renderTabBody(); });
  }
  if (setup) {
    setup.value = state.filter.setup ?? '';
    setup.addEventListener('change', () => { state.filter.setup = setup.value; renderTabBody(); });
  }
  const from = document.getElementById('jf-from') as HTMLInputElement | null;
  const to = document.getElementById('jf-to') as HTMLInputElement | null;
  from?.addEventListener('change', () => { state.filter.from = from.value || undefined; renderTabBody(); });
  to?.addEventListener('change', () => { state.filter.to = to.value || undefined; renderTabBody(); });
  document.getElementById('j-trades-add')?.addEventListener('click', () => openTradeModal(null));
  document.getElementById('j-trades-sync')?.addEventListener('click', () => void handleSyncMt5());
  document.querySelectorAll<HTMLButtonElement>('[data-j-edit-trade]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const trade = state.trades.find((t) => t.id === btn.dataset.jEditTrade);
      if (trade) openTradeModal(trade);
    });
  });
  document.querySelectorAll<HTMLButtonElement>('[data-j-jump-trade]').forEach((btn) => {
    btn.addEventListener('click', () => jumpToTrade(btn.dataset.jJumpTrade ?? '', false));
  });
  document.querySelectorAll<HTMLButtonElement>('[data-j-replay-trade]').forEach((btn) => {
    btn.addEventListener('click', () => jumpToTrade(btn.dataset.jReplayTrade ?? '', true));
  });
  document.querySelectorAll<HTMLButtonElement>('[data-j-del-trade]').forEach((btn) => {
    btn.addEventListener('click', () => void deleteTrade(btn.dataset.jDelTrade ?? ''));
  });
}

function jumpToTrade(tradeId: string, replay: boolean): void {
  const trade = state.trades.find((t) => t.id === tradeId);
  if (!trade) return;
  if (!tradeJumpHandler) {
    toast('图表还没准备好，无法定位', 'warn', 2200);
    return;
  }
  closeJournal();
  tradeJumpHandler(trade, replay);
}

/* ───────────────────────── 交易表单弹窗 ───────────────────────── */

function openTradeModal(trade: TradeRecordEx | null): void {
  closeSubModal();
  const existingNote = trade ? state.notes.find((n) => n.linkedTradeIds?.includes(trade.id)) : undefined;
  const modal = document.createElement('div');
  modal.className = 'j-modal-backdrop';
  const isEdit = !!trade;
  const dir = trade?.direction ?? 'long';
  const sym = trade?.symbol ?? SYMBOLS[0]!;
  const knownSymbol = SYMBOLS.includes(sym);
  modal.innerHTML = `
    <div class="j-modal" role="dialog" aria-modal="true" aria-label="${isEdit ? '编辑交易' : '记一笔交易'}">
      <div class="j-modal-head">
        <div class="j-modal-title">${isEdit ? '编辑交易' : '记一笔交易'}</div>
        <button class="j-close" type="button" data-jm-close title="关闭">✕</button>
      </div>
      <div class="j-modal-body">
        <div class="j-form-hint j-context" id="jt-context" style="display:none;color:#7ea6ff;font-weight:600"></div>
        <div class="j-form-grid">
          <label class="j-field"><span>品种 *</span>
            <select id="jt-symbol" class="j-input">${SYMBOL_OPTIONS}</select>
            <input id="jt-symbol-custom" class="j-input" type="text" placeholder="自定义品种代码，如 XAUUSD" style="display:none;margin-top:6px" value="${knownSymbol ? '' : esc(sym)}" />
          </label>
          <label class="j-field"><span>方向 *</span>
            <div class="j-radio-row">
              <label class="j-radio"><input type="radio" name="jt-dir" value="long"${dir === 'long' ? ' checked' : ''} /> <span class="pos">做多</span></label>
              <label class="j-radio"><input type="radio" name="jt-dir" value="short"${dir === 'short' ? ' checked' : ''} /> <span class="neg">做空</span></label>
            </div>
          </label>
          <label class="j-field"><span>入场时间（北京时间）</span><input id="jt-entry-time" class="j-input" type="datetime-local" value="${esc(toInputTime(trade?.entryTime ?? Date.now()))}" /></label>
          <label class="j-field"><span>出场时间（北京时间，待平仓可留空）</span><input id="jt-exit-time" class="j-input" type="datetime-local" value="${esc(toInputTime(trade?.exitTime))}" /></label>
          <label class="j-field"><span>入场价 *</span><input id="jt-entry" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.entryPrice)}" /></label>
          <label class="j-field"><span>出场价</span><input id="jt-exit" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.exitPrice)}" /></label>
          <label class="j-field"><span>止损价</span><input id="jt-stop" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.stopPrice)}" /></label>
          <label class="j-field"><span>止盈价</span><input id="jt-target" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.targetPrice)}" /></label>
          <label class="j-field"><span>仓位（手 / 数量）</span><input id="jt-qty" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.quantity)}" /></label>
          <label class="j-field"><span>净盈亏（账户货币）</span><input id="jt-pnl" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.pnl)}" /></label>
          <label class="j-field"><span>风险金额（计划最大亏损）</span><input id="jt-risk" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.riskAmount)}" /></label>
          <label class="j-field"><span>R 倍数（留空按 盈亏÷风险 自动）</span><input id="jt-r" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.rMultiple)}" /></label>
          <label class="j-field"><span>策略 / 形态</span><input id="jt-setup" class="j-input" type="text" list="jt-setup-list" placeholder="如 阿布-区间突破 / 回踩EMA20" value="${esc(trade?.setup ?? '')}" />
            <datalist id="jt-setup-list">${[...new Set(state.trades.map((t) => t.setup).filter(Boolean))].map((s) => `<option value="${esc(s!)}"></option>`).join('')}</datalist>
          </label>
          <label class="j-field"><span>标签（逗号分隔）</span><input id="jt-tags" class="j-input" type="text" placeholder="如 突破,回踩,失败复盘" value="${esc((trade?.tags ?? []).join(','))}" /></label>
          <label class="j-field"><span>情绪 / 心态</span><input id="jt-emotion" class="j-input" type="text" list="jt-emotion-list" placeholder="如 平静 / 急躁 / 犹豫" value="${esc(trade?.emotion ?? '')}" />
            <datalist id="jt-emotion-list"><option value="平静"></option><option value="果断"></option><option value="犹豫"></option><option value="急躁"></option><option value="追单"></option><option value="恐惧"></option></datalist>
          </label>
          <label class="j-field"><span>计划 R:R（可选）</span><input id="jt-planned-rr" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.plannedRR)}" /></label>
          <label class="j-field"><span>手续费（支出填负数）</span><input id="jt-fee" class="j-input" type="text" inputmode="decimal" value="${rawNum(trade?.fee ?? null)}" /></label>
          <label class="j-field"><span>出场原因</span>
            <select id="jt-exit-reason" class="j-input">
              ${['', '止盈', '止损', '手动平仓', '结构失效', '回本离场', '时间到了'].map((v) => `<option value="${v}"${(trade?.exitReason ?? '') === v ? ' selected' : ''}>${v || '（未填）'}</option>`).join('')}
            </select>
          </label>
          <label class="j-field"><span>是否符合交易计划</span>
            <select id="jt-compliant" class="j-input">
              ${['', '符合', '偏离', '违规'].map((v) => `<option value="${v}"${(trade?.compliant ?? '') === v ? ' selected' : ''}>${v || '（未填）'}</option>`).join('')}
            </select>
          </label>
          <label class="j-field"><span>实盘 / 模拟</span>
            <select id="jt-mode" class="j-input">
              ${['实盘', '模拟'].map((v) => `<option value="${v}"${(trade?.mode ?? '实盘') === v ? ' selected' : ''}>${v}</option>`).join('')}
            </select>
          </label>
        </div>
        <label class="j-field j-field-full"><span>复盘备注 / 交易理由</span><textarea id="jt-notes" class="j-input j-textarea" rows="4" placeholder="当时看到了什么？为什么进场？止损放哪里？结果如何？做对了什么、下次改进什么？">${esc(trade?.notes ?? '')}</textarea></label>
        <div class="j-form-hint">提示：填写了风险金额（或 R 倍数）后，R 会自动参与平均 R 统计；未平仓可只填入场信息，平仓后再补出场时间/价格/盈亏即可参与统计。填入出场价而不填盈亏时，可按下方按钮用「价差 × 仓位」估算（不计手续费与合约乘数）。</div>
      </div>
      <div class="j-modal-foot">
        <button class="j-btn j-btn-ghost" type="button" id="jt-calc-pnl" title="用 (出场价 − 入场价) × 方向 × 仓位 估算净盈亏">按价差估算盈亏</button>
        ${isEdit && existingNote ? `<button class="j-btn j-btn-ghost" type="button" id="jt-open-note">打开关联复盘笔记</button>` : ''}
        <span class="j-foot-spacer"></span>
        <button class="j-btn j-btn-ghost" type="button" data-jm-close>取消</button>
        <button class="j-btn j-btn-primary" type="button" id="jt-save">${isEdit ? '保存修改' : '保存交易'}</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  document.getElementById('journal-root')?.classList.add('has-modal');

  const symSel = document.getElementById('jt-symbol') as HTMLSelectElement;
  if (!knownSymbol) symSel.value = 'CUSTOM';
  syncCustomSymbolField();

  modal.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    if (target === modal || target.closest('[data-jm-close]')) closeSubModal();
  });
  symSel.addEventListener('change', syncCustomSymbolField);

  (document.getElementById('jt-calc-pnl') as HTMLButtonElement).addEventListener('click', () => {
    const entry = numOrNull((document.getElementById('jt-entry') as HTMLInputElement).value);
    const exit = numOrNull((document.getElementById('jt-exit') as HTMLInputElement).value);
    const qty = numOrNull((document.getElementById('jt-qty') as HTMLInputElement).value) ?? 1;
    const direction = (document.querySelector('input[name="jt-dir"]:checked') as HTMLInputElement | null)?.value ?? 'long';
    if (entry == null || exit == null) {
      toast('请先填写入场价和出场价', 'warn', 1800);
      return;
    }
    const pnl = direction === 'long' ? (exit - entry) * qty : (entry - exit) * qty;
    (document.getElementById('jt-pnl') as HTMLInputElement).value = String(Number(pnl.toFixed(4)));
    toast(`已按价差估算：${fmtSigned(pnl)}（未计手续费）`, 'info', 2000);
  });

  document.getElementById('jt-open-note')?.addEventListener('click', () => {
    if (existingNote) {
      closeSubModal();
      state.tab = 'notes';
      state.activeNoteId = existingNote.id;
      renderJournal();
      openNoteModal(existingNote);
    }
  });

  (document.getElementById('jt-save') as HTMLButtonElement).addEventListener('click', () => void saveTradeForm(trade));
}

function syncCustomSymbolField(): void {
  const sel = document.getElementById('jt-symbol') as HTMLSelectElement | null;
  const custom = document.getElementById('jt-symbol-custom') as HTMLInputElement | null;
  if (!sel || !custom) return;
  custom.style.display = sel.value === 'CUSTOM' ? '' : 'none';
}

async function saveTradeForm(existing: TradeRecordEx | null): Promise<void> {
  const val = (idValue: string): string => (document.getElementById(idValue) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null)?.value?.trim() ?? '';
  const symSel = val('jt-symbol');
  const symbol = symSel === 'CUSTOM' ? val('jt-symbol-custom').toUpperCase() : symSel;
  if (!symbol) { toast('请填写品种代码', 'warn', 1800); return; }
  const entryPrice = numOrNull(val('jt-entry'));
  if (entryPrice == null) { toast('请填写入场价', 'warn', 1800); return; }
  const entryTime = fromInputTime(val('jt-entry-time')) ?? Date.now();
  const direction = ((document.querySelector('input[name="jt-dir"]:checked') as HTMLInputElement | null)?.value ?? 'long') as 'long' | 'short';
  const now = Date.now();
  const pnl = numOrNull(val('jt-pnl'));
  const riskAmount = numOrNull(val('jt-risk'));
  let rMultiple = numOrNull(val('jt-r'));
  if (pnl != null && riskAmount != null && riskAmount > 0 && (rMultiple == null || existing == null)) {
    // 允许 R 留空时自动推导；如果用户未改 R 也保持一致
    if (rMultiple == null) rMultiple = Number((pnl / riskAmount).toFixed(4));
  }
  const record: TradeRecordEx = {
    id: existing?.id ?? id('tr'),
    symbol,
    direction,
    entryTime,
    entryPrice,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const exitTime = fromInputTime(val('jt-exit-time'));
  if (exitTime != null) record.exitTime = exitTime;
  const exitPrice = numOrNull(val('jt-exit'));
  if (exitPrice != null) record.exitPrice = exitPrice;
  const stopPrice = numOrNull(val('jt-stop'));
  if (stopPrice != null) record.stopPrice = stopPrice;
  const targetPrice = numOrNull(val('jt-target'));
  if (targetPrice != null) record.targetPrice = targetPrice;
  const quantity = numOrNull(val('jt-qty'));
  if (quantity != null) record.quantity = quantity;
  if (pnl != null) record.pnl = pnl;
  if (riskAmount != null) record.riskAmount = riskAmount;
  if (rMultiple != null) record.rMultiple = rMultiple;
  const plannedRR = numOrNull(val('jt-planned-rr'));
  if (plannedRR != null) record.plannedRR = plannedRR;
  const setup = val('jt-setup');
  if (setup) record.setup = setup;
  const tags = val('jt-tags').split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
  if (tags.length > 0) record.tags = tags;
  const emotion = val('jt-emotion');
  if (emotion) record.emotion = emotion;
  const notes = val('jt-notes');
  if (notes) record.notes = notes;
  const fee = numOrNull(val('jt-fee'));
  if (fee != null) record.fee = fee;
  const exitReason = val('jt-exit-reason');
  if (exitReason) record.exitReason = exitReason;
  const compliant = val('jt-compliant');
  if (compliant) record.compliant = compliant;
  const mode = val('jt-mode');
  if (mode) record.mode = mode;
  // 平台与来源：同步进来的记录保持原样，手工记录标成“手工 / 复盘台”
  record.platform = existing?.platform || '手工';
  record.source = existing?.source || '复盘台';

  try {
    await getJournalRepository().trades.upsert(record);
    closeSubModal();
    await reloadJournal();
    state.tab = state.tab === 'overview' || state.tab === 'trades' ? state.tab : 'trades';
    renderJournal();
    toast(existing ? '交易已更新' : '已记录 1 笔交易', 'success', 2000);
  } catch (error) {
    toast(`保存失败：${error instanceof Error ? error.message : String(error)}`, 'error', 3600);
  }
}

async function deleteTrade(tradeId: string): Promise<void> {
  const trade = state.trades.find((t) => t.id === tradeId);
  if (!trade) return;
  if (!window.confirm(`确定删除这笔 ${symbolMeta(trade.symbol).name} ${trade.direction === 'long' ? '多' : '空'}单记录？`)) return;
  try {
    await getJournalRepository().trades.delete(tradeId);
    await reloadJournal();
    renderJournal();
    toast('交易已删除', 'info', 1800);
  } catch (error) {
    toast(`删除失败：${error instanceof Error ? error.message : String(error)}`, 'error', 3600);
  }
}

/* ───────────────────────── 自动记账：MT5 成交同步 / 币安截图识别 ───────────────────────── */

async function handleSyncMt5(): Promise<void> {
  const btn = document.getElementById('j-sync-mt5') as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  toast('正在从本机 MT5 读取最近 30 天的已平仓成交…', 'info', 2200);
  try {
    const result = await syncMt5Deals(30);
    await reloadJournal();
    renderJournal();
    toast(
      `MT5 同步完成：扫描 ${result.scanned} 笔，新增 ${result.added} 笔，更新 ${result.updated} 笔${result.account ? `（账户 ${result.account}）` : ''}`,
      'success',
      4600,
    );
  } catch (error) {
    toast(`同步失败：${error instanceof Error ? error.message : String(error)}`, 'error', 5600);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function handleOcrFile(input: HTMLInputElement): Promise<void> {
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
  toast('正在本机离线识别截图（图片不会上传）…', 'info', 2200);
  try {
    const result = await ocrScreenshot(dataUrl);
    if (result.rows.length === 0) {
      toast(
        result.skipped.length > 0
          ? `识别到 ${result.skipped.length} 条，但缺少平仓时间或开仓价，已跳过`
          : '没有在截图里识别到成交记录（需要币安“历史成交”页面的整屏截图）',
        'warn',
        4600,
      );
      return;
    }
    openOcrConfirmModal(result.rows, result.skipped);
  } catch (error) {
    toast(`识别失败：${error instanceof Error ? error.message : String(error)}`, 'error', 5600);
  }
}

function openOcrConfirmModal(rows: SyncedRow[], skipped: string[]): void {
  closeSubModal();
  const modal = document.createElement('div');
  modal.className = 'j-modal-backdrop';
  const body = rows.map((row, index) => `
    <tr>
      <td><input type="checkbox" class="j-ocr-check" data-index="${index}" checked /></td>
      <td>${esc(row.symbol ?? '')}</td>
      <td class="${row.side === 'short' ? 'neg' : 'pos'} b">${row.side === 'short' ? '空' : '多'}</td>
      <td class="j-time">${esc(row.open_time ?? '—')} → ${esc(row.close_time ?? '—')}</td>
      <td class="num">${fmtNum(row.entry_price ?? null, 2)} → ${fmtNum(row.exit_price ?? null, 2)}</td>
      <td class="num">${fmtNum(row.qty ?? null, 4)}</td>
      <td class="num ${(row.net ?? 0) > 0 ? 'pos' : (row.net ?? 0) < 0 ? 'neg' : ''}">${fmtSigned(row.net ?? null)}</td>
    </tr>`).join('');
  modal.innerHTML = `
    <div class="j-modal" role="dialog" aria-modal="true" aria-label="确认识别结果">
      <div class="j-modal-head">
        <div class="j-modal-title">确认识别结果（${rows.length} 笔）</div>
        <button class="j-close" type="button" data-jm-close title="关闭">✕</button>
      </div>
      <div class="j-modal-body">
        <div class="j-form-hint">识别结果只是草稿：确认无误后再入库。同一笔（品种 + 开仓价 + 平仓价 + 开仓时间）重复识别不会重复记账。${skipped.length > 0 ? `另有 ${skipped.length} 条因缺少字段被跳过。` : ''}</div>
        <div class="j-table-wrap"><table class="j-table">
          <thead><tr><th></th><th>品种</th><th>方向</th><th>开仓 → 平仓（北京时间）</th><th class="num">开仓价 → 平仓价</th><th class="num">数量</th><th class="num">已实现盈亏</th></tr></thead>
          <tbody>${body}</tbody>
        </table></div>
      </div>
      <div class="j-modal-foot">
        <span class="j-foot-spacer"></span>
        <button class="j-btn j-btn-ghost" type="button" data-jm-close>取消</button>
        <button class="j-btn j-btn-primary" type="button" id="j-ocr-import">导入选中的记录</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  document.getElementById('journal-root')?.classList.add('has-modal');

  modal.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    if (target === modal || target.closest('[data-jm-close]')) closeSubModal();
  });

  document.getElementById('j-ocr-import')?.addEventListener('click', () => void (async () => {
    const picked: SyncedRow[] = [];
    modal.querySelectorAll<HTMLInputElement>('.j-ocr-check').forEach((box) => {
      if (box.checked) {
        const row = rows[Number(box.dataset.index)];
        if (row) picked.push(row);
      }
    });
    if (picked.length === 0) {
      toast('没有勾选任何记录', 'warn', 2000);
      return;
    }
    try {
      const result = await importSyncedRows(picked);
      closeSubModal();
      await reloadJournal();
      state.tab = 'trades';
      renderJournal();
      toast(`已导入：新增 ${result.added} 笔，更新 ${result.updated} 笔`, 'success', 3600);
    } catch (error) {
      toast(`导入失败：${error instanceof Error ? error.message : String(error)}`, 'error', 4600);
    }
  })());
}

/* ───────────────────────── 复盘笔记 tab ───────────────────────── */

function renderNotes(): string {
  const notes = state.notes;
  if (notes.length === 0) {
    return `<div class="j-empty">
      <div class="j-empty-icon">📝</div>
      <h3>还没有复盘笔记</h3>
      <p>把每天的盘前计划、盘后复盘、做对与做错的地方写下来，可以关联到交易记录和品种，导出报告时一并包含。</p>
      <div class="j-empty-actions"><button class="j-btn j-btn-primary" type="button" id="j-notes-add">写第一篇复盘笔记</button></div>
    </div>`;
  }
  const active = notes.find((n) => n.id === state.activeNoteId) ?? notes[0]!;
  state.activeNoteId = active.id;
  const list = notes.map((n) => {
    const m = n.symbol ? symbolMeta(n.symbol) : null;
    return `<button type="button" class="j-note-item${n.id === active.id ? ' active' : ''}" data-j-note="${esc(n.id)}">
      <div class="j-note-item-top"><span class="j-note-date">${esc(n.date)}</span>${m ? `<span class="j-note-sym"><i style="background:${m.color}"></i>${esc(m.name)}</span>` : ''}</div>
      <div class="j-note-title">${esc(n.title || '未命名笔记')}</div>
      <div class="j-note-preview">${esc((n.contentMarkdown || '').replace(/[#>*`_\-]+/g, ' ').replace(/\s+/g, ' ').slice(0, 70))}</div>
    </button>`;
  }).join('');
  return `<div class="j-notes-layout">
    <div class="j-notes-list">
      <button type="button" class="j-btn j-btn-primary j-notes-add" id="j-notes-add">＋ 写复盘笔记</button>
      <div class="j-notes-items">${list}</div>
    </div>
    <div class="j-notes-view" id="j-note-view"></div>
  </div>`;
}

let notesBindings = false;
function bindNoteEvents(): void {
  document.getElementById('j-notes-add')?.addEventListener('click', () => openNoteModal(null));
  document.querySelectorAll<HTMLButtonElement>('[data-j-note]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeNoteId = btn.dataset.jNote ?? null;
      renderTabBody();
    });
  });
  renderNoteView();
  void notesBindings;
  notesBindings = true;
}

function renderNoteView(): void {
  const box = document.getElementById('j-note-view');
  if (!box) return;
  const note = state.notes.find((n) => n.id === state.activeNoteId);
  if (!note) { box.innerHTML = ''; return; }
  const linked = (note.linkedTradeIds ?? []).map((tid) => state.trades.find((t) => t.id === tid)).filter((t): t is TradeRecord => !!t);
  box.innerHTML = `
    <div class="j-note-view-head">
      <div>
        <div class="j-note-view-title">${esc(note.title || '未命名笔记')}</div>
        <div class="j-note-view-meta">${esc(note.date)}${note.symbol ? ` · ${esc(symbolMeta(note.symbol).name)}` : ''}${(note.tags ?? []).length ? ` · ${(note.tags ?? []).map((t) => `<span class="j-tag j-tag-dim">${esc(t)}</span>`).join('')}` : ''} · 更新于 ${fmtTime(note.updatedAt)}</div>
      </div>
      <div class="j-actions">
        <button type="button" class="j-btn j-btn-ghost" data-j-note-edit>编辑</button>
        <button type="button" class="j-btn j-btn-ghost j-danger" data-j-note-del>删除</button>
      </div>
    </div>
    ${linked.length > 0 ? `<div class="j-note-linked"><span class="j-muted">关联交易：</span>${linked.map((t) => `<span class="j-tag">${esc(symbolMeta(t.symbol).name)} ${t.direction === 'long' ? '多' : '空'} ${fmtSigned(t.pnl)}</span>`).join('')}</div>` : ''}
    <div class="j-note-content">${renderSimpleMarkdown(note.contentMarkdown)}</div>`;
  box.querySelector('[data-j-note-edit]')?.addEventListener('click', () => openNoteModal(note));
  box.querySelector('[data-j-note-del]')?.addEventListener('click', () => void deleteNote(note));
}

/** 极简 Markdown 渲染（标题/加粗/列表/段落/代码，不执行任何 HTML）。 */
function renderSimpleMarkdown(md: string): string {
  const lines = (md ?? '').replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inList: 'ul' | 'ol' | null = null;
  let inCode = false;
  let codeBuf: string[] = [];
  const inline = (text: string): string =>
    esc(text)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  const closeList = () => { if (inList) { out.push(`</${inList}>`); inList = null; } };
  for (const raw of lines) {
    if (/^```/.test(raw.trim())) {
      if (inCode) { out.push(`<pre>${esc(codeBuf.join('\n'))}</pre>`); codeBuf = []; inCode = false; }
      else { closeList(); inCode = true; }
      continue;
    }
    if (inCode) { codeBuf.push(raw); continue; }
    const line = raw.trimEnd();
    if (!line.trim()) { closeList(); continue; }
    const hMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (hMatch) { closeList(); const lvl = hMatch[1]!.length; out.push(`<h${lvl + 2}>${inline(hMatch[2]!)}</h${lvl + 2}>`); continue; }
    const ulMatch = line.match(/^\s*[-*+]\s+(.*)$/);
    if (ulMatch) { if (inList !== 'ul') { closeList(); inList = 'ul'; out.push('<ul>'); } out.push(`<li>${inline(ulMatch[1]!)}</li>`); continue; }
    const olMatch = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (olMatch) { if (inList !== 'ol') { closeList(); inList = 'ol'; out.push('<ol>'); } out.push(`<li>${inline(olMatch[1]!)}</li>`); continue; }
    if (/^---+$/.test(line.trim())) { closeList(); out.push('<hr/>'); continue; }
    if (line.startsWith('> ')) { closeList(); out.push(`<blockquote>${inline(line.slice(2))}</blockquote>`); continue; }
    closeList();
    out.push(`<p>${inline(line)}</p>`);
  }
  if (inCode) out.push(`<pre>${esc(codeBuf.join('\n'))}</pre>`);
  closeList();
  return out.join('\n') || '<p class="j-muted">（空白笔记）</p>';
}

function openNoteModal(note: ReviewNote | null): void {
  closeSubModal();
  const modal = document.createElement('div');
  modal.className = 'j-modal-backdrop';
  const isEdit = !!note;
  const date = note?.date ?? todayIso();
  // 从交易清单中可选关联
  const tradeOptions = state.trades.slice(0, 60).map((t) => `<option value="${esc(t.id)}"${note?.linkedTradeIds?.includes(t.id) ? ' selected' : ''}>${esc(symbolMeta(t.symbol).name)} ${t.direction === 'long' ? '多' : '空'} ${fmtTime(t.entryTime, false)} ${t.pnl != null ? fmtSigned(t.pnl) : '持仓'}</option>`).join('');
  modal.innerHTML = `
    <div class="j-modal j-modal-note" role="dialog" aria-modal="true" aria-label="${isEdit ? '编辑复盘笔记' : '写复盘笔记'}">
      <div class="j-modal-head">
        <div class="j-modal-title">${isEdit ? '编辑复盘笔记' : '写复盘笔记'}</div>
        <button class="j-close" type="button" data-jm-close title="关闭">✕</button>
      </div>
      <div class="j-modal-body">
        <div class="j-form-grid j-form-grid-3">
          <label class="j-field"><span>日期</span><input id="jn-date" class="j-input" type="date" value="${esc(date)}" /></label>
          <label class="j-field"><span>品种（可选）</span><select id="jn-symbol" class="j-input"><option value="">通用 / 不关联</option>${SYMBOL_OPTIONS}</select></label>
          <label class="j-field"><span>标签（逗号分隔）</span><input id="jn-tags" class="j-input" type="text" placeholder="如 盘前计划,复盘,教训" value="${esc((note?.tags ?? []).join(','))}" /></label>
        </div>
        <label class="j-field j-field-full"><span>标题</span><input id="jn-title" class="j-input" type="text" placeholder="如：12月18日 黄金回踩EMA20 复盘" value="${esc(note?.title ?? '')}" /></label>
        <label class="j-field j-field-full"><span>正文（Markdown：## 小标题、- 列表、**加粗**）</span><textarea id="jn-content" class="j-input j-textarea j-textarea-lg" rows="14" placeholder="## 今日交易总结&#10;- 做对了什么：&#10;- 做错了什么：&#10;## 明日计划&#10;- ">${esc(note?.contentMarkdown ?? '')}</textarea></label>
        <label class="j-field j-field-full"><span>关联交易（可多选）</span><select id="jn-linked" class="j-input j-multi" multiple size="4">${tradeOptions}</select></label>
        <div class="j-form-hint">也可以先保存笔记，之后再从交易表单点「＋ 复盘笔记」或在这里关联交易。</div>
      </div>
      <div class="j-modal-foot">
        ${!isEdit ? `<button class="j-btn j-btn-ghost" type="button" id="jn-template" title="生成盘前/盘后复盘模板">填入模板</button>` : ''}
        <span class="j-foot-spacer"></span>
        <button class="j-btn j-btn-ghost" type="button" data-jm-close>取消</button>
        <button class="j-btn j-btn-primary" type="button" id="jn-save">${isEdit ? '保存修改' : '保存笔记'}</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  document.getElementById('journal-root')?.classList.add('has-modal');
  const symSel = document.getElementById('jn-symbol') as HTMLSelectElement;
  const currentSym = note?.symbol ?? '';
  if (currentSym && !SYMBOLS.includes(currentSym)) symSel.value = 'CUSTOM';
  else if (currentSym) symSel.value = currentSym;

  modal.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    if (target === modal || target.closest('[data-jm-close]')) closeSubModal();
  });
  document.getElementById('jn-template')?.addEventListener('click', () => {
    const ta = document.getElementById('jn-content') as HTMLTextAreaElement;
    const tpl = `## 盘前观察与计划\n- 关键结构（区间 / 趋势 / 级别）：\n- 关注价位：\n\n## 交易执行\n- 做对了什么：\n- 做错了什么：\n\n## 改进与明日计划\n- 下次只做：\n`;
    if (!ta.value.trim() || window.confirm('用模板覆盖当前正文？')) ta.value = tpl;
  });
  document.getElementById('jn-save')?.addEventListener('click', () => void saveNoteForm(note));
}

async function saveNoteForm(existing: ReviewNote | null): Promise<void> {
  const val = (idValue: string): string => (document.getElementById(idValue) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null)?.value ?? '';
  const title = val('jn-title').trim();
  const content = val('jn-content').trim();
  if (!title && !content) { toast('请至少填写标题或正文', 'warn', 1800); return; }
  let symbol: string | undefined = val('jn-symbol') || undefined;
  if (symbol === 'CUSTOM') symbol = undefined;
  const tags = val('jn-tags').split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
  const linkedSel = document.getElementById('jn-linked') as HTMLSelectElement | null;
  const linked = linkedSel ? Array.from(linkedSel.selectedOptions).map((o) => o.value) : [];
  const now = Date.now();
  const note: ReviewNote = {
    id: existing?.id ?? id('nt'),
    date: val('jn-date') || todayIso(),
    title: title || '未命名笔记',
    contentMarkdown: content,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  if (symbol) note.symbol = symbol;
  if (tags.length > 0) note.tags = tags;
  if (linked.length > 0) note.linkedTradeIds = linked;
  try {
    await getJournalRepository().notes.upsert(note);
    closeSubModal();
    await reloadJournal();
    state.tab = 'notes';
    state.activeNoteId = note.id;
    renderJournal();
    toast(existing ? '笔记已更新' : '复盘笔记已保存', 'success', 2000);
  } catch (error) {
    toast(`保存失败：${error instanceof Error ? error.message : String(error)}`, 'error', 3600);
  }
}

async function deleteNote(note: ReviewNote): Promise<void> {
  if (!window.confirm(`确定删除笔记「${note.title || '未命名'}」？`)) return;
  try {
    await getJournalRepository().notes.delete(note.id);
    await reloadJournal();
    state.activeNoteId = state.notes[0]?.id ?? null;
    renderJournal();
    toast('笔记已删除', 'info', 1800);
  } catch (error) {
    toast(`删除失败：${error instanceof Error ? error.message : String(error)}`, 'error', 3600);
  }
}

/* ───────────────────────── 复盘报告 tab ───────────────────────── */

function renderReport(): string {
  if (state.trades.length === 0 && state.notes.length === 0) {
    return `<div class="j-empty"><div class="j-empty-icon">📄</div><h3>还没有可生成报告的数据</h3><p>先记几笔交易或写几篇复盘笔记，这里会自动汇总成 Markdown 复盘报告。</p></div>`;
  }
  const md = buildReportForTrades(state.trades, state.notes, 10000);
  return `
    <div class="j-report-toolbar">
      <div class="j-report-meta">按当前全部数据生成：${state.trades.length} 笔交易 · ${state.notes.length} 篇笔记 · 起始权益 10,000（已平仓口径，UTC）</div>
      <div class="j-report-actions">
        <button type="button" class="j-btn j-btn-ghost" id="jr-copy">复制 Markdown</button>
        <button type="button" class="j-btn j-btn-ghost" id="jr-download">下载 .md</button>
        <button type="button" class="j-btn j-btn-primary" id="jr-preview-toggle">预览渲染</button>
      </div>
    </div>
    <pre id="jr-md" class="j-report-md">${esc(md)}</pre>
    <div id="jr-preview" class="j-report-preview j-note-content" style="display:none"></div>`;
}

function bindReportEvents(): void {
  const md = buildReportForTrades(state.trades, state.notes, 10000);
  document.getElementById('jr-copy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(md);
      toast('Markdown 报告已复制到剪贴板', 'success', 2000);
    } catch {
      // 剪贴板可能不可用（file:// 或 WebView 权限），退回选中复制
      const ta = document.createElement('textarea');
      ta.value = md;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast('Markdown 报告已复制', 'success', 2000); }
      catch { toast('复制失败，请手动选择文本', 'warn', 2200); }
      ta.remove();
    }
  });
  document.getElementById('jr-download')?.addEventListener('click', () => {
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `复盘报告_${todayIso()}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast('已下载 Markdown 报告', 'success', 2000);
  });
  document.getElementById('jr-preview-toggle')?.addEventListener('click', () => {
    const pre = document.getElementById('jr-md') as HTMLElement | null;
    const prev = document.getElementById('jr-preview') as HTMLElement | null;
    const btn = document.getElementById('jr-preview-toggle') as HTMLButtonElement | null;
    if (!pre || !prev || !btn) return;
    const showingPreview = prev.style.display !== 'none';
    if (showingPreview) {
      prev.style.display = 'none';
      pre.style.display = '';
      btn.textContent = '预览渲染';
    } else {
      prev.innerHTML = renderSimpleMarkdown(md);
      prev.style.display = '';
      pre.style.display = 'none';
      btn.textContent = '查看 Markdown 源码';
    }
  });
}

/* ───────────────────────── 备份导入导出 ───────────────────────── */

async function handleExportBackup(): Promise<void> {
  try {
    const json = await backupToJson();
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `复盘台交易日志备份_${todayIso()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    toast(`已导出备份：${state.trades.length} 笔交易、${state.notes.length} 篇笔记`, 'success', 2600);
  } catch (error) {
    toast(`导出备份失败：${error instanceof Error ? error.message : String(error)}`, 'error', 4000);
  }
}

async function handleImportBackup(input: HTMLInputElement): Promise<void> {
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    const mode = window.confirm('导入备份\n\n点「确定」= 合并到现有数据（相同 id 覆盖）\n点「取消」= 清空现有交易/笔记后完整替换\n\n（仅影响交易日志与笔记，不影响 K 线和画线）')
      ? 'merge'
      : 'replace';
    const summary = await restoreFromJson(text, mode);
    await reloadJournal();
    renderJournal();
    toast(`备份已${mode === 'merge' ? '合并' : '导入'}：${summary.trades} 笔交易、${summary.notes} 篇笔记`, 'success', 3000);
  } catch (error) {
    toast(`导入备份失败：${error instanceof Error ? error.message : String(error)}`, 'error', 4600);
  }
}

/* ───────────────────────── 子弹窗清理 ───────────────────────── */

function closeSubModal(): void {
  document.querySelectorAll('.j-modal-backdrop').forEach((el) => el.remove());
  document.getElementById('journal-root')?.classList.remove('has-modal');
}

export { INSTRUMENTS };
