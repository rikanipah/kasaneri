/** 锚点交互控制器的依赖分组与公开接口定义。 */
import type { Anchor } from '../../core/model';
import type { Draft } from '../primitives';

export type AnchorActionsDeps = {
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    recordUndo: (entry: { run: (applied: () => void) => Promise<void> }) => void;
    open: (id: string, source?: Anchor, force?: boolean) => Promise<void>;
  };
  editor: {
    current: () => Draft | null;
    editorFor: (
      section: 'question' | 'answer',
    ) => { view: import('../editor').ReadingEditor['view']; sourcePosition: (offset: number) => number } | null;
    forgetDraft: (id: string) => void;
    isDirected: (id: string) => boolean;
  };
  views: {
    browser: {
      visible: () => boolean;
      hasUnsavedEdit: (id: string, content: string, answer: string) => boolean;
      reloadEdit: (id: string) => Promise<void>;
      refresh: () => void;
    };
    focusInMemoryTree: (id: string) => void;
    memoryFocus: () => string | null;
    systemZone?: () => boolean;
  };
  relations: {
    pickRelatedCard: (
      draft: Draft,
      section: 'question' | 'answer',
      from: number,
      to: number,
      relation: 'parent' | 'sibling' | 'child',
    ) => void;
    pickDirectCard: (
      draft: Draft,
      section: 'question' | 'answer',
      from: number,
      to: number,
      role: 'parent' | 'sibling' | 'child',
    ) => void;
    createDirectCard?: (
      draft: Draft,
      section: 'question' | 'answer',
      from: number,
      to: number,
      role: 'parent' | 'child',
      kind: 'topic' | 'cloze' | 'material',
    ) => void;
    placeDirectCard: (id: string, targetId: string, role: 'parent' | 'sibling' | 'child') => Promise<boolean>;
    pickPrerequisite: (
      draft: Draft,
      section: 'question' | 'answer',
      from: number,
      to: number,
      role: 'parent' | 'child',
    ) => void;
  };
  refresh: {
    anchors: () => Promise<void>;
    relations: () => Promise<void>;
    counts: () => Promise<void>;
    memory: () => Promise<void>;
  };
};

export type AnchorActions = {
  cancelReselection: () => void;
  showAnchorMenu: (
    event: MouseEvent,
    ids: Array<{ id: string; prerequisite: boolean }>,
    section: 'question' | 'answer',
  ) => void;
  showRelatedMenu: (draft: Draft, section: 'question' | 'answer', from: number, to: number, event: MouseEvent) => void;
  showSelectionAnchorMenu: (
    event: MouseEvent,
    section: 'question' | 'answer',
    from: number,
    to: number,
  ) => Promise<void>;
};
