/** 卡片菜单工厂的依赖分组与公开接口定义。 */
import type { ImageOcclusionUndo } from '../../core/image-occlusion';
import type { MemoryTreeRowItem, TreeNode } from '../../core/model';
import type { MenuTone } from '../primitives';
import type { Draft } from '../primitives';
import type { AttachmentTarget } from '../editor';
import type { UndoEntry } from '../primitives';

export type CardMenusDeps = {
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    message: (text: string) => void;
    recordUndo: (entry: UndoEntry) => void;
  };
  state: {
    currentDraft: () => Draft | null;
    pickDirectCard: (id: string, zone: 'parent' | 'sibling' | 'child') => void;
    cancelPrerequisite: (
      targetId: string,
      direction: NonNullable<MemoryTreeRowItem['prerequisiteDirection']>,
      focusId?: string | null,
    ) => void;
    openCardInfo: (id: string) => Promise<void>;
    openWorkspace: (id: string) => void;
  };
  views: {
    browser: {
      visible: boolean;
      hasUnsavedEdit(id: string, content: string, answer: string): boolean;
      reloadEdit(id: string): Promise<void>;
      refresh(): void;
    };
    tree: { refresh(ids: Array<string | null>, extra?: string): Promise<void>; reveal(id: string): Promise<void> };
    relationsPanel: {
      openPicker(
        id: string,
        kind: 'related' | 'memory',
        onPick: (targetId: string) => void,
        scope?: 'all' | 'parent' | 'child' | 'sibling',
      ): void;
    };
  };
  refresh: {
    afterLink: (kind: 'memory' | 'related') => void;
    cardKinds: (cards: readonly TreeNode[]) => Promise<void>;
    occlusionViews: (sourceId: string, undo: ImageOcclusionUndo, undone?: boolean) => Promise<void>;
  };
};

export interface CardMenus {
  showEditorInsertMenu(
    event: MouseEvent,
    attachment: () => void,
    fileLink: () => void,
    addReadingPoint?: () => void,
  ): void;
  showAttachmentMenu(event: MouseEvent, attachment: AttachmentTarget, occlude?: () => Promise<void>): void;
  showWorkspaceAttachmentMenu(
    draft: Draft,
    section: 'question' | 'answer',
    event: MouseEvent,
    attachment: AttachmentTarget,
  ): void;
  prerequisiteItems(id: string): ReadonlyArray<readonly [string, () => void, { tone?: MenuTone }?]>;
  createRelated(id: string, relation: 'parent' | 'child' | 'sibling'): void;
  convertToRelated(id: string): void;
  relationContext(
    item: MemoryTreeRowItem,
    selected: MemoryTreeRowItem[],
    event: MouseEvent,
    focusId?: string | null,
    hasDirectParent?: boolean,
  ): void;
  openMemoryCard(id: string): void;
  openCard(id: string): void;
}
