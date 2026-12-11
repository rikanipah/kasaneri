/** 跨窗口 IPC 事件监听与主工作区同步调度。 */
import { isReviewDeckId, isSystemFolderId, type Anchor, type Material, type TreeNode } from '../../core/model';
import { t } from '../../core/i18n';
import type { StudyRequest } from '../../study/contracts';
import { isDirty } from '../primitives';
import type { Configuration } from '../preferences';
import type { StudySession } from './session';
import type { WorkspaceEditor } from './workspace-editor';

export type WindowEventsDeps = {
  flags: {
    mode: 'main' | 'review' | 'system' | 'card' | 'browser' | 'add' | 'stats' | 'graph';
    zone: 'review' | 'system' | null;
    hasZoneTree: boolean;
    soloBrowser: boolean;
    soloCard: string | null;
    soloWindow: boolean;
  };
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    studyRequest: StudyRequest;
    enqueue: (task: () => Promise<void>) => Promise<void>;
    open: (
      id: string,
      source?: Anchor,
      force?: boolean,
      treeScroll?: 'center' | 'preserve' | 'selected',
    ) => Promise<void>;
    save: () => Promise<void>;
    emptyWorkspace: (message: string) => void;
    commitFocusedTableCell: () => void;
  };
  views: {
    workspaceEditor: WorkspaceEditor;
    session: StudySession;
    tree: {
      nodes: Map<string, TreeNode>;
      selectedNode: () => TreeNode | null;
      update: (node: TreeNode) => void;
      reveal: (id: string) => Promise<void>;
      refresh: (parentIds: Array<string | null>) => Promise<void>;
      reset: () => Promise<void>;
    };
    browser: { readonly visible: boolean; refresh: () => Promise<void>; flushEdit: () => Promise<void> };
    zoneTriage: { stop: () => void; refreshQueue: () => Promise<void> } | null;
  };
  state: {
    setActiveReviewDeckId: (id: string) => void;
    setActiveFolderId: (id: string | null) => void;
    setPinnedReturnCardId: (id: string) => void;
    setConfiguration: (config: Configuration) => void;
    applyConfiguration: () => void;
  };
  refresh: {
    renderBreadcrumbs: (note: Material) => Promise<void>;
    refreshCounts: () => Promise<void>;
    refreshRelations: () => Promise<void>;
    refreshAnchors: () => Promise<void>;
    refreshStudyView: (settings: boolean) => Promise<void>;
    refreshZoneTree: () => Promise<void>;
    refreshAfterDirectoryRemoval: (parentIds: Array<string | null>) => Promise<void>;
    recordCreation: (node: Material) => void;
  };
};

export function bindWindowEvents(groupedDeps: WindowEventsDeps): void {
  const deps = {
    ...groupedDeps.flags,
    ...groupedDeps.services,
    ...groupedDeps.views,
    ...groupedDeps.state,
    ...groupedDeps.refresh,
  };
  const { workspaceEditor, session, tree, browser, request, enqueue } = deps;

  const refreshStandaloneCard = async (reload = false) => {
    if (!deps.soloCard) return;
    const live = await request<Material | null>('get', { id: deps.soloCard });
    if (!live) {
      workspaceEditor.forgetDraft(deps.soloCard);
      deps.emptyWorkspace(t('这张卡片已被删除。'));
      return;
    }
    const draft = workspaceEditor.current;
    if (!draft || (reload && !isDirty(draft))) {
      await deps.open(deps.soloCard, undefined, true);
      return;
    }
    draft.note = {
      ...draft.note,
      parentId: live.parentId,
      folderId: live.folderId,
      sourceId: live.sourceId,
      anchor: live.anchor,
    };
    await deps.renderBreadcrumbs(draft.note);
  };

  if (deps.hasZoneTree) {
    window.reading.onZoneActivate(
      ({ deckId, folderId, cardId }) =>
        void enqueue(async () => {
          document.body.inert = false;
          if (cardId && session.study?.mode !== 'cards') {
            await deps.open(cardId, undefined, true, 'center');
            return;
          }
          const id = deps.zone === 'review' ? deckId : folderId;
          if (id && (deps.zone === 'review' ? isReviewDeckId(id) : isSystemFolderId(id))) {
            await tree.reveal(id);
            if (deps.zone === 'review' && tree.selectedNode()?.id === id) deps.setActiveReviewDeckId(id);
          }
          if (session.study?.mode === 'cards') await deps.refreshStudyView(false);
          else void deps.refreshCounts().catch(() => {});
        }),
    );
  }

  if (deps.mode === 'main') {
    window.reading.onFocusTodoCard(
      id =>
        void enqueue(async () => {
          await deps.open(id, undefined, true, 'center');
          if (workspaceEditor.current?.note.id !== id) return;
          deps.setPinnedReturnCardId(id);
          session.renderControls();
        }),
    );
  }

  window.reading.onCloseRequested(() => {
    deps.commitFocusedTableCell();
    for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close();
    document.getElementById('move-picker')?.remove();
    void enqueue(async () => {
      document.body.inert = true;
      try {
        await deps.save();
        await browser.flushEdit();
        if (deps.mode === 'review' && session.study?.mode === 'cards') {
          await deps.studyRequest('reviewStop', { mode: 'cards' });
          session.study = null;
          session.answerShown = false;
          session.editing = false;
          session.applyPresentation();
        }
        deps.zoneTriage?.stop();
        const lastId = workspaceEditor.current?.note.id || null;
        if (deps.mode === 'main') {
          await request('settingSet', { key: 'lastNode', value: lastId });
          void window.reading.uiStateSet('lastNode', lastId).catch(() => {});
        } else if (deps.zone) {
          void window.reading.uiStateSet('lastNode.' + deps.zone, lastId).catch(() => {});
        }
        window.reading.confirmClose();
        if (deps.zone) document.body.inert = false;
      } catch (error) {
        document.body.inert = false;
        throw error;
      }
    });
  });

  window.reading.onNodeRenamed(
    (id, title) =>
      void enqueue(async () => {
        const node = tree.nodes.get(id);
        if (node) tree.update({ ...node, title });
        const cached = workspaceEditor.getDraft(id);
        if (cached) cached.note = { ...cached.note, title };
        const current = workspaceEditor.current;
        if (current?.note.id === id) current.note = { ...current.note, title };
        if (current) await deps.renderBreadcrumbs(current.note);
        if (!deps.soloWindow) await deps.refreshRelations();
        if (browser.visible) void browser.refresh();
      }),
  );

  window.reading.onNodeRemoved(
    (parentId, destinationId) =>
      void enqueue(async () => {
        if (deps.soloBrowser) {
          void browser.refresh();
          return;
        }
        if (deps.soloCard) {
          await refreshStandaloneCard();
          return;
        }
        if (deps.soloWindow) return;
        await deps.refreshAfterDirectoryRemoval([parentId, destinationId]);
        await deps.zoneTriage?.refreshQueue();
      }),
  );

  window.reading.onCardSaved(saved => {
    if (deps.soloBrowser) {
      void browser.refresh();
      return;
    }
    const draft = workspaceEditor.current;
    if (
      !draft ||
      draft.note.id !== saved.id ||
      saved.revision <= draft.note.revision ||
      !saved.documents ||
      isDirty(draft)
    )
      return;
    const kindChanged = saved.kind !== undefined && saved.kind !== draft.note.kind;
    draft.note = {
      ...draft.note,
      revision: saved.revision,
      content: saved.content,
      answer: saved.answer,
      documents: saved.documents,
      ...(saved.kind ? { kind: saved.kind } : {}),
    };
    draft.content = saved.content;
    draft.answer = saved.answer;
    draft.savedContent = saved.content;
    draft.savedAnswer = saved.answer;
    draft.documents = saved.documents;
    if (kindChanged) {
      void enqueue(async () => {
        await deps.open(saved.id, undefined, true, 'preserve');
        await deps.refreshCounts();
      });
      return;
    }
    const editors = workspaceEditor.editors;
    try {
      const question = editors?.question;
      if (question) question.restoreDocument(saved.documents.content, question.view.state.selection.main.head);
      const answer = editors?.answer;
      if (answer) answer.restoreDocument(saved.documents.answer, answer.view.state.selection.main.head);
    } catch {}
    void deps.refreshAnchors();
  });

  window.reading.onStudyChanged(
    (settings, relationsChanged, zonesChanged) =>
      void enqueue(async () => {
        if (deps.soloBrowser) {
          void browser.refresh();
          return;
        }
        if (deps.soloCard || deps.soloWindow) return;
        if (deps.hasZoneTree && zonesChanged) {
          await deps.refreshZoneTree();
          await deps.zoneTriage?.refreshQueue();
        }
        await deps.refreshStudyView(settings);
        if (relationsChanged) await deps.refreshAnchors();
      }),
  );

  window.reading.onDirectoryMoved(
    parentIds =>
      void enqueue(async () => {
        if (deps.soloBrowser) {
          void browser.refresh();
          return;
        }
        if (deps.soloCard) {
          await refreshStandaloneCard();
          return;
        }
        if (deps.soloWindow) return;
        await tree.refresh(parentIds);
        const draft = workspaceEditor.current;
        if (draft) {
          const live = await request<Material | null>('get', { id: draft.note.id });
          if (live) {
            draft.note = {
              ...draft.note,
              parentId: live.parentId,
              folderId: live.folderId,
              sourceId: live.sourceId,
              anchor: live.anchor,
            };
            deps.setActiveFolderId(live.folderId);
            await deps.renderBreadcrumbs(draft.note);
          }
        }
        await deps.refreshAnchors();
        await deps.refreshStudyView(false);
      }),
  );

  window.reading.onSyncedContent(
    (applied, parentId, nodeId) =>
      void enqueue(async () => {
        if (deps.soloBrowser) {
          void browser.refresh();
          return;
        }
        if (deps.soloCard) {
          if (applied) await refreshStandaloneCard(true);
          return;
        }
        if (deps.soloWindow) return;
        if (applied) {
          if (parentId) await tree.refresh([parentId]);
          else await tree.reset();
          if (nodeId && !deps.hasZoneTree) {
            const created = await request<Material | null>('get', { id: nodeId });
            if (created) deps.recordCreation(created);
          }
          await deps.refreshCounts();
          await deps.refreshRelations();
          await deps.refreshAnchors();
        } else {
          deps.setConfiguration(await deps.studyRequest('configGet'));
          deps.applyConfiguration();
          await deps.refreshCounts();
        }
        if (browser.visible) void browser.refresh();
      }),
  );
}
