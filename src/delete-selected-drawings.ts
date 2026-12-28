/**
 * 键盘 Delete 删除当前选中的画线（复盘台主图与实时看盘共用）。
 *
 * TradeCanvas 3.16 自带右键菜单里的删除，但选中画线后按 Delete 没有绑定任何动作；
 * 两个界面的根节点 / 文档级快捷键也各自接管，所以在应用层统一补上：
 *  - 只删「当前已选中」的画线（点击图形后出现控制点即为选中），不碰未选中的；
 *  - 一次删除多个选中图元只算一步，Ctrl+Z 能整批恢复；
 *  - 锁定的画线库会保留，这里把实际删除数量 / 锁定数量返回给调用方提示。
 */
import type { Chart } from '@tradecanvas/chart';

export interface DeleteSelectedResult {
  /** 选中（准备删除）的画线数量 */
  selected: number;
  /** 实际删掉的数量 */
  removed: number;
  /** 因为锁定/隐藏等原因没删掉的数量 */
  kept: number;
}

export const EMPTY_DELETE_RESULT: DeleteSelectedResult = { selected: 0, removed: 0, kept: 0 };

export function deleteSelectedDrawings(chart: Chart | null | undefined): DeleteSelectedResult {
  if (!chart) return { ...EMPTY_DELETE_RESULT };
  let ids: string[] = [];
  try {
    const many = (chart as unknown as { getSelectedDrawingIds?: () => string[] }).getSelectedDrawingIds;
    if (typeof many === 'function') {
      const list = many.call(chart);
      if (Array.isArray(list)) ids = list.filter((id): id is string => typeof id === 'string' && id.length > 0);
    }
    if (ids.length === 0) {
      const one = (chart as unknown as { getSelectedDrawingId?: () => string | null }).getSelectedDrawingId;
      const id = typeof one === 'function' ? one.call(chart) : null;
      if (typeof id === 'string' && id.length > 0) ids = [id];
    }
  } catch {
    return { ...EMPTY_DELETE_RESULT };
  }
  if (ids.length === 0) return { ...EMPTY_DELETE_RESULT };

  let removed = 0;
  try {
    removed = Number((chart as unknown as { removeDrawings?: (list: readonly string[]) => number }).removeDrawings?.call(chart, ids)) || 0;
  } catch {
    removed = 0;
  }
  removed = Math.max(0, Math.min(ids.length, Math.floor(removed)));
  return { selected: ids.length, removed, kept: ids.length - removed };
}

/** 是否是不应抢占 Delete 键的纯按键（无 Ctrl/Alt/Win/Shift 组合） */
export function isPlainDeleteKey(event: KeyboardEvent): boolean {
  return event.key === 'Delete' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
}
