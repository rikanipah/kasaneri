/** 复习会话依赖分组类型与状态标记定义。 */
import type { Anchor, HighlightVisibility, TreeNode } from '../../core/model';
import type { CommandId } from '../../core/settings';
import type { CardFlags, Draft, UndoEntry } from '../primitives';
import type { EditorMode, ReadingEditor } from '../editor';

export type { CardFlags };

export type SessionDeps = {
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    open: (
      id: string,
      source?: Anchor,
      force?: boolean,
      treeScroll?: 'center' | 'preserve' | 'selected',
    ) => Promise<void>;
    refreshCounts: () => Promise<void>;
    refreshLater: (holdChanged: boolean) => Promise<void>;
    message: (text: string) => void;
    recordUndo: (entry: UndoEntry) => void;
    canUndo: () => boolean;
  };
  views: {
    browser: () => { visible: boolean; flushEdit: () => Promise<void>; hide: () => void };
    tree: () => {
      update(node: TreeNode): void;
      reveal(id: string): void;
      setReviewDue(id: string, dueAt: number | null): void;
    };
    editors: () => { question: ReadingEditor; answer?: ReadingEditor } | null;
    current: () => Draft | null;
    emptyWorkspace: (text: string) => void;
  };
  state: {
    settings: () => { showHardRating: boolean; showEasyRating: boolean };
    highlights: () => HighlightVisibility;
    opensReviewZone: boolean;
    systemZone?: boolean;
    pinnedReturnCard: () => string | null;
    clearPinnedReturnCard: () => void;
    patchCardFlags: (id: string, patch: CardFlags) => void;
    clearCardFlags: (id: string) => void;
  };
  readingAndMode: {
    currentReadingPosition: () => number;
    readingPosition: (id: string) => number;
    editorMode: () => EditorMode;
    setEditorMode: (mode: EditorMode) => void;
  };
  ui: {
    hideStudyMenu: () => void;
    applyCardBadge: () => void;
    onPresentationChange: () => void;
    scrollEditorTo: (position: number) => void;
    shortcutKey: (id: CommandId) => string;
    shortcutTitle: (label: string, id: CommandId) => string;
    flashCardNotice: (text: string) => void;
  };
};
