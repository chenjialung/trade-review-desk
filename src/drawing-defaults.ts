/**
 * 画线工具默认模板记忆（复盘台 + 实时看盘共用）
 *
 * 以前：每次新画一条线，样式都回到库里写死的默认（蓝色 1px 实线、斐波那契默认级别）。
 * 现在：你只要改过某一条画线的样式或工具选项（颜色、线宽、线型、填充、文字、斐波那契各级别颜色/显隐/数值等），
 * 这一类工具就把这次修改记成默认模板；下次再选同类工具时，新画出来的线直接沿用上次的样式与选项。
 * 按“工具类型”分别记忆（趋势线、水平线、矩形、斐波那契回撤……互不影响），存在 localStorage：
 *   trade-review-desk:drawing-defaults-v1
 * 复盘台与实时看盘同源（127.0.0.1:4173），在任一处修改都会同步生效。
 *
 * 实现说明：TradeCanvas 自带按类型保存“工具选项”的能力（setDrawingToolDefaults），
 * 但“样式”（颜色/线宽/线型/填充/文字）只有一个全局 activeStyle，没有按类型区分。
 * 所以这里在切换工具时把该类型上次的样式写进 activeStyle，并在新图元创建后补一次样式/选项；
 * 监听 drawingUpdate 来捕获用户在设置弹窗/样式工具条里的修改。
 */
import type { Chart } from '@tradecanvas/chart';

type Bag = Record<string, unknown>;

export interface SavedDrawingDefault {
  style?: Bag;
  options?: Bag;
  updatedAt?: number;
}

export type DrawingDefaultsStore = Record<string, SavedDrawingDefault>;

export const DRAWING_DEFAULTS_STORAGE_KEY = 'trade-review-desk:drawing-defaults-v1';
const RR_ONLY_DEFAULTS_MIGRATED_KEY = 'trade-review-desk:drawing-defaults-rr-only-v1';

function isBag(value: unknown): value is Bag {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clone<T>(value: T): T {
  try { return JSON.parse(JSON.stringify(value)) as T; } catch { return value; }
}

function same(a: unknown, b: unknown): boolean {
  try { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); } catch { return false; }
}

export function loadDrawingDefaults(): DrawingDefaultsStore {
  try {
    const raw = localStorage.getItem(DRAWING_DEFAULTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isBag(parsed)) return {};
    const out: DrawingDefaultsStore = {};
    for (const [type, entry] of Object.entries(parsed)) {
      if (!type || !isBag(entry)) continue;
      const item: SavedDrawingDefault = {};
      if (isBag(entry.style) && Object.keys(entry.style).length > 0) item.style = clone(entry.style);
      if (isBag(entry.options) && Object.keys(entry.options).length > 0) item.options = clone(entry.options);
      if (typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)) item.updatedAt = entry.updatedAt;
      if (item.style || item.options) out[type] = item;
    }
    // 仓位工具改版：旧模板若保存过 showLabels=true（或没写），迁移为只显示紧凑 R:R；
    // 迁移只做一次，之后用户在设置里手动重新开启完整标签仍会被记住。
    let rrChanged = false;
    let migrated = false;
    try { migrated = localStorage.getItem(RR_ONLY_DEFAULTS_MIGRATED_KEY) === '1'; } catch { migrated = false; }
    if (!migrated) {
      const rr = out.riskReward;
      if (rr?.options && rr.options.showLabels !== false) {
        out.riskReward = { ...rr, options: { ...rr.options, showLabels: false } };
        rrChanged = true;
      }
      try { localStorage.setItem(RR_ONLY_DEFAULTS_MIGRATED_KEY, '1'); } catch { /* ignore */ }
      if (rrChanged) {
        try { localStorage.setItem(DRAWING_DEFAULTS_STORAGE_KEY, JSON.stringify(out)); } catch { /* ignore */ }
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveDrawingDefaults(store: DrawingDefaultsStore): void {
  try { localStorage.setItem(DRAWING_DEFAULTS_STORAGE_KEY, JSON.stringify(store)); } catch { /* localStorage 满/禁用时忽略 */ }
}

/**
 * 同一页面里可能同时存在两张图（复盘台主图 + 实时看盘图），
 * 它们必须共用同一份内存模板库；否则在实时看盘里改的样式，主图那边的 keeper 看不到
 * （localStorage 的 storage 事件不会在同一个 document 内触发）。
 */
let sharedStore: DrawingDefaultsStore | null = null;
function getSharedStore(): DrawingDefaultsStore {
  if (!sharedStore) sharedStore = loadDrawingDefaults();
  return sharedStore;
}

export class DrawingDefaultsKeeper {
  private readonly chart: Chart;
  private store: DrawingDefaultsStore;
  /** 库初始的全局默认样式（蓝 1px 实线 + 默认填充），用来在切工具时清掉上一个工具留下的样式键 */
  private readonly baseStyle: Bag;
  private applying = false;
  private disposed = false;
  private saveTimer: number | null = null;
  private readonly handlers: Array<{ type: 'drawingUpdate' | 'drawingCreate' | 'drawingToolChange'; fn: (event: unknown) => void }> = [];

  constructor(chart: Chart) {
    this.chart = chart;
    this.store = getSharedStore();
    let base: Bag = {};
    try { base = clone(chart.getDrawingStyle() as unknown as Bag) || {}; } catch { base = {}; }
    this.baseStyle = base;
    this.applySavedOptions();
    this.attach();
  }

  private payload(event: unknown): { id?: string; type?: string; tool?: string | null; drawn?: boolean } {
    return ((event as { payload?: { id?: string; type?: string; tool?: string | null; drawn?: boolean } } | null)?.payload) ?? {};
  }

  /** 把保存过的“工具选项”灌进库的按类型默认值（库在 ChartWidget 构造时已经加载过它自己那份 tcw:drawing-defaults） */
  private applySavedOptions(): void {
    for (const [type, entry] of Object.entries(this.store)) {
      if (!entry.options) continue;
      try { this.chart.setDrawingToolDefaults(type as never, clone(entry.options) as never); } catch { /* 未知/已下线工具类型忽略 */ }
    }
  }

  private attach(): void {
    const onUpdate = (event: unknown) => {
      if (this.applying || this.disposed) return;
      const { id } = this.payload(event);
      if (id) this.capture(id);
    };
    const onCreate = (event: unknown) => {
      if (this.applying || this.disposed) return;
      const { id, type, drawn } = this.payload(event);
      // 只处理用户刚用鼠标新画出来的图元；加载存档/撤销重做/粘贴/代码添加都不动
      if (drawn === true && id && type) this.applyToCreated(id, type);
    };
    const onTool = (event: unknown) => {
      if (this.applying || this.disposed) return;
      const tool = this.payload(event).tool;
      if (typeof tool === 'string' && tool) this.applyStyleForTool(tool);
    };
    const pairs: Array<{ type: 'drawingUpdate' | 'drawingCreate' | 'drawingToolChange'; fn: (event: unknown) => void }> = [
      { type: 'drawingUpdate', fn: onUpdate },
      { type: 'drawingCreate', fn: onCreate },
      { type: 'drawingToolChange', fn: onTool },
    ];
    for (const pair of pairs) {
      try { this.chart.on(pair.type, pair.fn as never); this.handlers.push(pair); } catch { /* ignore */ }
    }
  }

  private findDrawing(id: string): { id: string; type: string; style?: unknown; options?: unknown } | null {
    try {
      const list = this.chart.getDrawings() as unknown as Array<{ id: string; type: string; style?: unknown; options?: unknown }>;
      return list.find((d) => d.id === id) || null;
    } catch { return null; }
  }

  /** 用户改了某条画线（样式或选项）→ 记成该类型的新默认模板 */
  private capture(id: string): void {
    const drawing = this.findDrawing(id);
    if (!drawing) return;
    const style = isBag(drawing.style) ? clone(drawing.style) : undefined;
    const options = isBag(drawing.options) && Object.keys(drawing.options).length > 0 ? clone(drawing.options) : undefined;
    if (!style && !options) return;
    const prev = this.store[drawing.type];
    if (prev && same(prev.style, style) && same(prev.options, options)) return; // 只是拖了锚点/时间，不改模板
    const entry: SavedDrawingDefault = { updatedAt: Date.now() };
    if (style) entry.style = style;
    if (options) entry.options = options;
    this.store[drawing.type] = entry;
    if (options) {
      try { this.chart.setDrawingToolDefaults(drawing.type as never, clone(options) as never); } catch { /* ignore */ }
    }
    this.scheduleSave();
  }

  /** 新图元画完：若已有该类型的模板，把样式与选项补齐（工具选项通常创建时已生效，这里兜底） */
  private applyToCreated(id: string, type: string): void {
    const entry = this.store[type];
    if (!entry) return;
    const drawing = this.findDrawing(id);
    if (!drawing) return;
    const patch: { style?: Bag; options?: Bag } = {};
    if (entry.style && isBag(drawing.style)) {
      const merged: Bag = { ...drawing.style, ...clone(entry.style) };
      if (!same(merged, drawing.style)) patch.style = merged;
    }
    if (entry.options) {
      const merged: Bag = { ...(isBag(drawing.options) ? drawing.options : {}), ...clone(entry.options) };
      if (!same(merged, drawing.options || {})) patch.options = merged;
    }
    if (!patch.style && !patch.options) return;
    this.applying = true;
    try { this.chart.updateDrawing(id, patch as never); } catch { /* ignore */ } finally { this.applying = false; }
  }

  /** 选中某个画线工具时，把该类型上次保存的样式写进全局 activeStyle，供新图元起始使用 */
  private applyStyleForTool(tool: string): void {
    const entry = this.store[tool];
    const next: Bag = { ...this.baseStyle, ...(entry?.style ? clone(entry.style) : {}) };
    this.applying = true;
    try { this.chart.setDrawingStyle(next as never); } catch { /* ignore */ } finally { this.applying = false; }
    if (entry?.options) {
      try { this.chart.setDrawingToolDefaults(tool as never, clone(entry.options) as never); } catch { /* ignore */ }
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer != null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => { this.saveTimer = null; this.flush(); }, 180);
  }

  flush(): void {
    if (this.saveTimer != null) { window.clearTimeout(this.saveTimer); this.saveTimer = null; }
    saveDrawingDefaults(this.store);
  }

  /** 当前记住的模板（供测试/调试） */
  snapshot(): DrawingDefaultsStore { return clone(this.store); }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.flush();
    for (const { type, fn } of this.handlers) {
      try { this.chart.off(type as never, fn as never); } catch { /* ignore */ }
    }
    this.handlers.length = 0;
  }
}
