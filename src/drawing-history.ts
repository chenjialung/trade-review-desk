/**
 * 画线撤销 / 重做历史（复盘台主图与实时看盘共用）。
 *
 * 为什么不用库自带的 undo()：
 *  - 库的 UndoRedoManager 把 EMA、时段标记等指标步骤和画线步骤混在同一个栈里，按 Ctrl+Z 撤完画线会继续把 EMA/时段标记也撤掉；
 *  - 库的快捷键监听挂在 document 上，且遇到 `[role="dialog"][aria-modal="true"]` 会直接跳过——实时看盘面板本身就是一个 aria-modal 对话框，
 *    所以实时看盘里按 Ctrl+Z 完全没反应；复盘台主图则是库自己撤一次、应用的 window 监听又撤一次，一次按键撤回两步。
 *
 * 这里改成应用层自己维护「画线快照」历史：
 *  - 只记录画线（drawingCreate / drawingUpdate / drawingRemove 之后去抖提交），拖动、改颜色、改文字等连续事件合并成一步；
 *  - undo 把上一份快照 setDrawings 回去，redo 放回下一份快照，互不干扰指标步骤；
 *  - 切换品种 / 周期 / 重新加载数据时 reset()，历史不会跨图串用；
 *  - clearDrawings() 这类不抛事件的整批清除由调用方手动 commit() 一次。
 */
import type { Chart, DrawingState } from '@tradecanvas/chart';

type DrawingChart = Pick<Chart, 'getDrawings' | 'setDrawings' | 'on' | 'off'>;

export interface DrawingHistoryOptions {
  /** 最多保留多少步（不含初始快照），默认 50 */
  limit?: number;
  /** 连续修改合并为一步的静默时间（毫秒），默认 300 */
  coalesceMs?: number;
  /** 返回 false 时忽略事件（恢复布局 / 切换品种期间由调用方设为 false） */
  shouldRecord?: () => boolean;
  /** undo / redo 把画线放回图表之后调用（保存布局、更新提示等） */
  onRestore?: () => void;
}

export interface DrawingHistoryState {
  canUndo: boolean;
  canRedo: boolean;
  undoCount: number;
  redoCount: number;
}

function serialize(drawings: readonly DrawingState[]): string {
  try {
    return JSON.stringify(drawings);
  } catch {
    return '[]';
  }
}

export class DrawingHistory {
  private readonly chart: DrawingChart;
  private readonly limit: number;
  private readonly coalesceMs: number;
  private readonly shouldRecord: (() => boolean) | undefined;
  private readonly onRestore: (() => void) | undefined;
  private readonly listeners: Array<{ event: string; handler: () => void }> = [];
  /** 每个元素是一份画线快照（JSON 字符串）；snapshots[index] 是当前状态 */
  private snapshots: string[] = ['[]'];
  private index = 0;
  private timer: number | undefined;
  private disposed = false;
  /** 应用快照期间忽略图表事件，避免自己触发自己 */
  private applying = false;

  constructor(chart: DrawingChart, options: DrawingHistoryOptions = {}) {
    this.chart = chart;
    const limit = Number(options.limit);
    this.limit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
    const coalesce = Number(options.coalesceMs);
    this.coalesceMs = Number.isFinite(coalesce) && coalesce >= 0 ? coalesce : 300;
    this.shouldRecord = options.shouldRecord;
    this.onRestore = options.onRestore;
    this.reset();
    this.bind('drawingCreate');
    this.bind('drawingUpdate');
    this.bind('drawingRemove');
  }

  private bind(event: string): void {
    const handler = () => this.scheduleCommit();
    try {
      this.chart.on(event as never, handler as never);
      this.listeners.push({ event, handler });
    } catch {
      // 事件注册失败时退化为只在手动 commit / undo 时记录
    }
  }

  /** 以当前画线为新的起点清空历史（打开面板、切换品种/周期、恢复布局之后调用） */
  reset(): void {
    if (this.timer != null) {
      try { window.clearTimeout(this.timer); } catch { /* ignore */ }
      this.timer = undefined;
    }
    this.snapshots = [this.currentSnapshot()];
    this.index = 0;
  }

  private currentSnapshot(): string {
    try {
      return serialize(this.chart.getDrawings() as DrawingState[]);
    } catch {
      return '[]';
    }
  }

  private scheduleCommit(): void {
    if (this.disposed || this.applying) return;
    if (this.shouldRecord && !this.shouldRecord()) return;
    if (this.timer != null) {
      try { window.clearTimeout(this.timer); } catch { /* ignore */ }
    }
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      this.commit();
    }, this.coalesceMs);
  }

  /** 立即把当前画线状态记成一步（与上一份快照相同则忽略）；新的一步会清掉可重做的分支 */
  commit(): void {
    if (this.timer != null) {
      try { window.clearTimeout(this.timer); } catch { /* ignore */ }
      this.timer = undefined;
    }
    if (this.disposed) return;
    const next = this.currentSnapshot();
    if (next === this.snapshots[this.index]) return;
    this.snapshots.length = this.index + 1;
    this.snapshots.push(next);
    this.index = this.snapshots.length - 1;
    while (this.snapshots.length > this.limit + 1) {
      this.snapshots.shift();
      this.index -= 1;
    }
  }

  /** 撤回一步：把上一份画线快照放回图表 */
  undo(): boolean {
    if (this.disposed) return false;
    this.commit();
    if (this.index <= 0) return false;
    this.index -= 1;
    this.apply();
    return true;
  }

  /** 重做一步：把下一份画线快照放回图表 */
  redo(): boolean {
    if (this.disposed) return false;
    this.commit();
    if (this.index >= this.snapshots.length - 1) return false;
    this.index += 1;
    this.apply();
    return true;
  }

  private apply(): void {
    let drawings: DrawingState[] = [];
    try {
      drawings = JSON.parse(this.snapshots[this.index] ?? '[]') as DrawingState[];
    } catch {
      drawings = [];
    }
    this.applying = true;
    try {
      this.chart.setDrawings(drawings);
    } finally {
      this.applying = false;
    }
    try { this.onRestore?.(); } catch { /* ignore */ }
  }

  getState(): DrawingHistoryState {
    return {
      canUndo: this.index > 0,
      canRedo: this.index < this.snapshots.length - 1,
      undoCount: this.index,
      redoCount: this.snapshots.length - 1 - this.index,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer != null) {
      try { window.clearTimeout(this.timer); } catch { /* ignore */ }
      this.timer = undefined;
    }
    for (const { event, handler } of this.listeners.splice(0)) {
      try { this.chart.off(event as never, handler as never); } catch { /* ignore */ }
    }
    this.snapshots = ['[]'];
    this.index = 0;
  }
}
