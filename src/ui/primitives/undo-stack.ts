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

export interface TextSnapshot {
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
  run: (applied: () => void) => Promise<void>;
  text?: TextSnapshot;
}

export interface UndoStack {
  push(entry: UndoEntry): void;
  latest(): UndoEntry | null;
  size(): number;

  remove(entry: UndoEntry): void;
  clear(): void;

  coalesceText(next: {
    id: string;
    section: 'question' | 'answer';
    previous: string;
    value: string;
    now: number;
    composition?: string;
    anchors: TextAnchorEdit[];
  }): boolean;
}

const DEFAULT_LIMIT = 100;
const TYPING_WINDOW_MS = 500;

export function createUndoStack(limit = DEFAULT_LIMIT): UndoStack {
  const entries: UndoEntry[] = [];
  return {
    push(entry) {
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
    },
    coalesceText(next) {
      const last = entries.length ? entries[entries.length - 1].text : undefined;
      if (!last) return false;
      if (!last.typedAt) return false;
      if (last.id !== next.id || last.section !== next.section) return false;
      if (last.after !== next.previous) return false;
      if (last.composition !== next.composition) return false;
      if (!next.composition && next.now - last.typedAt >= TYPING_WINDOW_MS) return false;
      last.after = next.value;
      if (next.anchors.length) last.anchors = mergeTextAnchorEdits([...last.anchors, ...next.anchors]);
      last.typedAt = next.now;
      return true;
    },
  };
}
