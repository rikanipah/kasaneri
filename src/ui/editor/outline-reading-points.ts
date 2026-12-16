/** 大纲栏「大纲／阅读点」视图纯合同：列表投影、隐藏态跳转的临时突出显示定时清除、重命名与删除闭合。 */
import type { EditorState, Transaction } from '@codemirror/state';
import {
  clearReadingPointFlash,
  flashingReadingPointId,
  listReadingPoints,
  locateReadingPoint,
  removeReadingPoint,
  renameReadingPoint,
  type ReadingPointMark,
  type ReadingPointTarget,
} from './reading-points';

export type OutlineMode = 'headings' | 'reading-points';
export const OUTLINE_MODES: readonly OutlineMode[] = ['headings', 'reading-points'];
export const DEFAULT_READING_POINT_FLASH_MS = 1600;

export function normalizeOutlineMode(mode: unknown): OutlineMode {
  return mode === 'reading-points' ? 'reading-points' : 'headings';
}

export interface OutlineReadingPointItem {
  readonly id: string;
  readonly name: string;
  readonly order: number;
  readonly viewIndex: number;
  readonly from: number;
  readonly to: number;
  readonly flashing: boolean;
}

/** 按编辑器顺序投影阅读点条目；隐藏正文高亮不影响列表完整可读。 */
export function outlineReadingPointItems(states: readonly EditorState[]): OutlineReadingPointItem[] {
  const items: OutlineReadingPointItem[] = [];
  states.forEach((state, viewIndex) => {
    const flashingId = flashingReadingPointId(state);
    for (const point of listReadingPoints(state)) {
      const first = point.ranges[0];
      if (!first) continue;
      const last = point.ranges[point.ranges.length - 1];
      items.push({
        id: point.id,
        name: point.name,
        order: items.length,
        viewIndex,
        from: first.start,
        to: last.end,
        flashing: flashingId === point.id,
      });
    }
  });
  return items;
}

export interface OutlineFlashScheduler {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const outlineFlashScheduler: OutlineFlashScheduler = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** 大纲栏可调用的编辑器目标：可附带 focus 与走编辑器门面的重命名/删除/定位入口。 */
export interface OutlineReadingPointTarget extends ReadingPointTarget {
  focus?: () => void;
  renameReadingPoint?: (id: string, name: string) => boolean;
  removeReadingPoint?: (id: string) => boolean;
  locateReadingPoint?: (id: string) => ReadingPointMark | null;
}

/** 大纲栏阅读点控制器：点击定位并临时突出显示，定时后清除突出显示且不改写用户显隐开关。 */
export class OutlineReadingPointController {
  private pending: { handle: unknown; target: ReadingPointTarget } | null = null;

  constructor(
    private readonly scheduler: OutlineFlashScheduler = outlineFlashScheduler,
    private readonly flashMs: number = DEFAULT_READING_POINT_FLASH_MS,
    private readonly onChange?: () => void,
  ) {}

  items(targets: readonly OutlineReadingPointTarget[]): OutlineReadingPointItem[] {
    return outlineReadingPointItems(targets.map(target => target.state));
  }

  private targetFor(targets: readonly OutlineReadingPointTarget[], id: string): OutlineReadingPointTarget | null {
    for (const target of targets) {
      if (listReadingPoints(target.state).some(point => point.id === id)) return target;
    }
    return null;
  }

  /** 清除上一次定位留下的临时突出显示与计时器。 */
  cancelFlash(): void {
    const previous = this.pending;
    if (!previous) return;
    this.pending = null;
    this.scheduler.clear(previous.handle);
    clearReadingPointFlash(previous.target);
  }

  /** 点击列表项：跳到阅读点并临时突出显示；隐藏态下仅放行该条目的突出显示。 */
  locate(targets: readonly OutlineReadingPointTarget[], id: string): ReadingPointMark | null {
    const target = this.targetFor(targets, id);
    if (!target) return null;
    this.cancelFlash();
    const mark = target.locateReadingPoint ? target.locateReadingPoint(id) : locateReadingPoint(target, id);
    if (!mark) return null;
    target.focus?.();
    const entry: { handle: unknown; target: ReadingPointTarget } = { handle: undefined, target };
    this.pending = entry;
    entry.handle = this.scheduler.set(() => {
      if (this.pending !== entry) return;
      this.pending = null;
      clearReadingPointFlash(target);
      this.onChange?.();
    }, this.flashMs);
    this.onChange?.();
    return mark;
  }

  /** 重命名闭合：列表即时得到新名称并通知外层刷新。 */
  rename(targets: readonly OutlineReadingPointTarget[], id: string, name: string): boolean {
    const trimmed = name.trim();
    const target = this.targetFor(targets, id);
    if (!target || !trimmed) return false;
    const changed = target.renameReadingPoint
      ? target.renameReadingPoint(id, trimmed)
      : renameReadingPoint(target, id, trimmed);
    if (changed) this.onChange?.();
    return changed;
  }

  /** 删除闭合：移除条目并清理可能残留的临时突出显示计时器。 */
  remove(targets: readonly OutlineReadingPointTarget[], id: string): boolean {
    const target = this.targetFor(targets, id);
    if (!target) return false;
    const wasFlashing = flashingReadingPointId(target.state) === id;
    if (wasFlashing) this.cancelFlash();
    const removed = target.removeReadingPoint ? target.removeReadingPoint(id) : removeReadingPoint(target, id);
    if (removed) this.onChange?.();
    return removed;
  }

  dispose(): void {
    this.cancelFlash();
  }
}

/** 供视图层构造轻量目标（测试用同样的结构即可脱离 DOM 驱动）。 */
export function createOutlineTarget(editor: {
  view: { readonly state: EditorState; dispatch: (tr: Transaction) => void; focus?: () => void };
  renameReadingPoint: (id: string, name: string) => boolean;
  removeReadingPoint: (id: string) => boolean;
  locateReadingPoint: (id: string) => ReadingPointMark | null;
}): OutlineReadingPointTarget {
  return {
    get state() {
      return editor.view.state;
    },
    dispatch: tr => editor.view.dispatch(tr),
    focus: () => editor.view.focus?.(),
    renameReadingPoint: (id, name) => editor.renameReadingPoint(id, name),
    removeReadingPoint: id => editor.removeReadingPoint(id),
    locateReadingPoint: id => editor.locateReadingPoint(id),
  };
}
