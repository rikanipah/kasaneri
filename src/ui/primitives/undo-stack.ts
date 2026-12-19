/**
 * 界面操作撤销栈：记录、弹出与连续打字文本合并（不依赖 DOM 与 IPC）。
 */
import type { AttachmentDocument } from '../../core/attachment-document';
import type { AnchorRangeUpdate } from '../../core/model';

export type TextAnchorEdit = Required<Pick<AnchorRangeUpdate, 'id' | 'directed' | 'ranges' | 'expected'>>;

export function mergeTextAnchorEdits(edits: readonly TextAnchorEdit[]): TextAnchorEdit[] {
  const merged = new Map<string, TextAnchorEdit>();
  for (const edit of edits) {
    const key = JSON.stringify([edit.directed, edit.id]);
    const previous = merged.get(key);
    merged.set(key, previous ? { ...edit, ranges: previous.ranges } : edit);
  }
  return [...merged.values()];
}

type UndoPoint = { readonly id: string; readonly name: string; readonly ranges: Readonly<AnchorRangeUpdate['ranges']> };
export type TextPointEdit = { before: readonly UndoPoint[]; after: readonly UndoPoint[] };

export interface TextSnapshot {
  points?: TextPointEdit;
  id: string;
  section: 'question' | 'answer';
  before: string;
  beforeDocument: AttachmentDocument;
  after: string;
  anchors: TextAnchorEdit[];

  typedAt: number;
  composition?: string;
}

export interface UndoEntry {
  run: (applied: (inverse?: UndoEntry) => void) => Promise<void>;
  text?: TextSnapshot;
  /** 归属卡片：归零卡片所有算法历史后按卡片整体失效，多窗撤销项同步失效。 */
  cardId?: string;
  cardIds?: readonly string[];
}

export interface UndoStack {
  push(entry: UndoEntry): void;
  latest(): UndoEntry | null;
  size(): number;

  remove(entry: UndoEntry): void;
  clear(): void;
  nextRedo(): UndoEntry | undefined;
  transfer(entry: UndoEntry, redo: boolean, inverse?: UndoEntry): void;
  /** 移除某张卡片的全部撤销项（含文本撤销项），返回移除条数。 */
  dropCard(cardId: string): number;

  coalesceText(next: {
    id: string;
    section: 'question' | 'answer';
    previous: string;
    value: string;
    now: number;
    composition?: string;
    anchors: TextAnchorEdit[];
    points?: TextPointEdit;
  }): boolean;
}

const DEFAULT_LIMIT = 100;
const TYPING_WINDOW_MS = 500;

export function createUndoStack(limit = DEFAULT_LIMIT): UndoStack {
  const entries: UndoEntry[] = [];
  const undone: UndoEntry[] = [];
  return {
    nextRedo: () => undone.at(-1),
    transfer(entry, redo, inverse) {
      const source = redo ? undone : entries;
      const target = redo ? entries : undone;
      if (source.at(-1) !== entry) {
        const index = source.indexOf(entry);
        if (index >= 0) source.splice(index, 1);
        undone.length = 0;
        return;
      }
      source.pop();
      if (inverse) target.push(inverse);
      else undone.length = 0;
    },
    push(entry) {
      undone.length = 0;
      entries.push(entry);
      if (entries.length > limit) entries.shift();
    },
    latest() {
      return entries.length ? entries[entries.length - 1] : null;
    },
    size() {
      return entries.length;
    },
    remove(entry) {
      const index = entries.indexOf(entry);
      if (index !== -1) entries.splice(index, 1);
    },
    clear() {
      entries.length = 0;
      undone.length = 0;
    },
    dropCard(cardId) {
      let removed = 0;
      for (let i = undone.length - 1; i >= 0; i--) {
        if (undone[i].text?.id === cardId) undone.splice(i, 1);
      }
      for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];
        if (entry.cardId === cardId || entry.cardIds?.includes(cardId) || entry.text?.id === cardId) {
          entries.splice(index, 1);
          removed++;
        }
      }
      return removed;
    },
    coalesceText(next) {
      const last = entries.length ? entries[entries.length - 1].text : undefined;
      if (!last || undone.length) return false;
      if (!last.typedAt) return false;
      if (last.id !== next.id || last.section !== next.section) return false;
      if (last.after !== next.previous) return false;
      if (last.composition !== next.composition) return false;
      if (!next.composition && next.now - last.typedAt >= TYPING_WINDOW_MS) return false;
      // 两次输入之间的独立增删或改名不能被合并为一次正文编辑。
      if (last.points?.after !== next.points?.before) return false;
      if (last.points && next.points) last.points.after = next.points.after;
      last.after = next.value;
      if (next.anchors.length) last.anchors = mergeTextAnchorEdits([...last.anchors, ...next.anchors]);
      last.typedAt = next.now;
      return true;
    },
  };
}
