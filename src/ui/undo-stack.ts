import type { AttachmentDocument } from '../core/attachment-document';

export interface TextSnapshot {
  id: string;
  section: 'question' | 'answer';
  before: string;
  beforeDocument: AttachmentDocument;
  after: string;
  typedAt: number;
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
  coalesceText(next: { id: string; section: 'question' | 'answer'; previous: string; value: string; now: number }): boolean;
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
      if (next.now - last.typedAt >= TYPING_WINDOW_MS) return false;
      last.after = next.value;
      last.typedAt = next.now;
      return true;
    },
  };
}
