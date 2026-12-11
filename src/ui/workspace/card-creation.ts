/** 卡片摘录与新建父卡协调逻辑。 */
import { t } from '../../core/i18n';
import { projectDocument, type AttachmentDocument } from '../../core/attachment-document';
import type { Material, TreeNode } from '../../core/model';
import type { DirectoryMoveRequest } from '../../data/directory-moves';
import type { TrashRequest } from '../../data/contracts';
import type { Draft } from '../primitives';
import type { UndoEntry } from '../primitives';

export interface CardCreationDeps {
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    directoryMove: DirectoryMoveRequest;
    trashRequest: TrashRequest;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    open: (id: string) => Promise<void>;
    message: (text: string) => void;
  };
  editor: {
    currentDraft: () => Draft | null;
    focusQuestionEditor: () => void;
    forgetDraft: (id: string) => void;
  };
  tree: {
    selectedTreeNode: () => TreeNode | null;
    refreshTree: (ids: Array<string | null>, extra?: string | null) => Promise<void>;
    revealTree: (id: string) => Promise<void>;
  };
  history: {
    recordCreation: (node: TreeNode) => void;
    recordUndo: (entry: UndoEntry) => void;
  };
  refresh: {
    renderBreadcrumbs: (note: Material) => Promise<void>;
    refreshAnchors: () => Promise<void>;
    refreshRelations: () => Promise<void>;
    refreshCounts: () => Promise<void>;
  };
}

export async function safeParentId(
  request: CardCreationDeps['services']['request'],
  id: string | null | undefined,
): Promise<string> {
  if (id) {
    const node = await request<TreeNode | null>('get', { id });
    if (node) return id;
  }
  return 'folder:unfiled';
}

export function createCardCreators(groupedDeps: CardCreationDeps) {
  const deps = {
    ...groupedDeps.services,
    ...groupedDeps.editor,
    ...groupedDeps.tree,
    ...groupedDeps.history,
    ...groupedDeps.refresh,
  };
  const resolveParent = (id: string | null | undefined) => safeParentId(deps.request, id);

  function directChildParent(draft: Draft | null, fromEditor = false): string | null {
    const current = draft?.note.id ?? null,
      selected = deps.selectedTreeNode()?.id ?? null;
    return fromEditor ? (current ?? selected) : (selected ?? current);
  }

  async function createExcerpt(
    draft: Draft | null,
    section: 'question' | 'answer',
    kind: 'extract' | 'cloze',
    from: number,
    to: number,
    document?: AttachmentDocument,
    fromEditor = false,
  ): Promise<void> {
    const source = draft ? (section === 'answer' ? draft.answer : draft.content) : '';
    const selected = document ? projectDocument(document) : to > from ? source.slice(from, to) : '';
    const hasSelection = !!selected.trim();
    const targetParent = directChildParent(draft, fromEditor);
    void deps.enqueue(async () => {
      if (draft && deps.currentDraft() !== draft) return;
      if (draft) await deps.save();
      if (draft && (section === 'answer' ? draft.answer : draft.content) !== source) return;
      const focus = deps.selectedTreeNode();
      const parentId = await resolveParent(targetParent);
      const payload = {
        parentId,
        kind: kind === 'cloze' ? 'cloze' : 'material',
        ...(hasSelection
          ? {
              content: selected,
              ...(document ? { documents: { content: document, answer: { text: '', objects: [] } } } : {}),
            }
          : {}),
        ...(kind === 'cloze' ? { answer: '' } : {}),
        ...(hasSelection &&
        draft &&
        (section === 'answer' || (draft.note.kind !== 'cloze' && parentId === draft.note.id))
          ? { from, to, section, revision: draft.note.revision, sourceId: draft.note.id }
          : {}),
      };
      const result = await deps.request<{ node: Material; undoable: boolean }>('create', payload);
      deps.recordCreation(result.node);
      await deps.refreshTree([parentId, focus?.parentId ?? null], parentId);
      await deps.open(result.node.id);
      deps.focusQuestionEditor();
      void deps.refreshCounts().catch(error => deps.message(error instanceof Error ? error.message : String(error)));
      deps.message(kind === 'cloze' ? t('已生成检测卡。') : t('已生成提取卡。'));
      if (draft && deps.currentDraft() === draft) await deps.refreshAnchors();
    });
  }

  async function createParentAbove(
    kind: 'topic' | 'material' | 'cloze',
    draft: Draft,
    section: 'question' | 'answer',
    from: number,
    to: number,
    jumpToParent = false,
  ): Promise<void> {
    const source = section === 'answer' ? draft.answer : draft.content;
    const selected = to > from ? source.slice(from, to) : '';
    await deps.enqueue(async () => {
      if (deps.currentDraft() !== draft) return;
      await deps.save();
      if ((section === 'answer' ? draft.answer : draft.content) !== source) return;
      const cardId = draft.note.id;
      const parentId = await resolveParent(draft.note.parentId);
      const { node: created } = await deps.request<{ node: Material }>('create', {
        parentId,
        kind,
        content: selected,
        ...(kind === 'cloze' ? { answer: '' } : {}),
      });
      const moved = await deps.directoryMove('moveCards', {
        ids: [cardId],
        parentId: created.id,
        allowCardParent: true,
      });
      deps.recordUndo({
        run: async applied => {
          await deps.save();
          await deps.directoryMove('restoreMovedCards', {
            previous: moved.moved,
            order: moved.order,
            expectedParentId: created.id,
            ...(moved.converted ? { converted: moved.converted } : {}),
          });
          await deps.trashRequest('undoCreation', { id: created.id });
          applied();
          deps.forgetDraft(created.id);
          await deps.refreshTree([parentId, cardId]);
          await deps.refreshRelations();
          await deps.refreshCounts();
        },
      });
      await deps.refreshTree([parentId, cardId, created.id], created.id);
      await deps.revealTree(created.id);
      await deps.refreshRelations();
      await deps.refreshCounts();
      await deps.save();
      if (jumpToParent) await deps.open(created.id);
      deps.message(
        kind === 'cloze' ? t('已生成检测卡。') : kind === 'topic' ? t('已生成主题卡。') : t('已生成提取卡。'),
      );
    });
  }

  return { createExcerpt, createParentAbove, directChildParent, safeParentId: resolveParent };
}
