/** 跨窗口 IPC 事件监听与主工作区同步调度。 */

import { hasCardDraft } from '../browser';
import { t } from '../../core/i18n';
import {
  type Anchor,
  isReviewDeckId,
  isSystemFolderId,
  type Material,
  type StudyRequest,
  type TreeNode,
} from '../../core/model';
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
    commitFocusedTableCell: () => boolean;
  };
  views: {
    workspaceEditor: WorkspaceEditor;
    session: StudySession;
    tree: {
      readonly byDueDate: boolean;
      nodes: Map<string, TreeNode>;
      selectedNode: () => TreeNode | null;
      update: (node: TreeNode) => void;
      reveal: (id: string) => Promise<void>;
      refresh: (parentIds: Array<string | null>) => Promise<void>;
      reset: () => Promise<void>;
    };
    browser: { readonly visible: boolean; refresh: () => Promise<void> };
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
    if (!draft || (reload && !workspaceEditor.hasPendingCurrentEdits)) {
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

  let switching:
    | {
        token: string;
        focus: Element | null;
        failures: number;
        preference: HTMLDialogElement | null;
        wasInert: boolean;
      }
    | undefined;
  let closeGeneration = 0;
  if (deps.hasZoneTree) {
    window.reading.onZoneActivate(
      ({ deckId, folderId, cardId }) =>
        void enqueue(async () => {
          if (switching) return;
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
          if (switching) return;
          await deps.open(id, undefined, true, 'center');
          if (workspaceEditor.current?.note.id !== id) return;
          deps.setPinnedReturnCardId(id);
          session.renderControls();
        }),
    );
  }

  const hasUnsubmittedForm = () => hasCardDraft(document.getElementById('add-card-form'));
  window.reading.onExportParameters(async options => {
    const dialog = document.querySelector<HTMLDialogElement>('#export-parameters')!;
    if (dialog.open || dialog.onclose || document.body.inert) return null;
    dialog.querySelector('h3')!.textContent = options.message;
    dialog.querySelector('p')!.textContent = options.detail;
    dialog.querySelector('label span')!.textContent = options.checkboxLabel;
    const input = dialog.querySelector('input')!;
    input.checked = options.checkboxChecked;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise<boolean | null>(resolve => {
      dialog.onclose = () => {
        dialog.onclose = null;
        resolve(dialog.returnValue === 'accept' ? input.checked : null);
      };
    });
  });
  const hasBlockingDialog = (preference: HTMLDialogElement | null) =>
    [...document.querySelectorAll('dialog[open]')].some(dialog => dialog !== preference);
  window.reading.onSwitchSave(async (token, phase, allowPreferences) => {
    if (phase === 'cancel') {
      if (switching?.token === token) {
        const { focus, preference, wasInert } = switching;
        switching = undefined;
        if (preference) preference.inert = wasInert;
        // 普通关闭可能先于切库开始，旧关闭回执被弃用后，仍在场的窗口必须恢复交互。
        document.body.inert = false;
        if (focus instanceof HTMLElement && focus.isConnected) focus.focus({ preventScroll: true });
      }
      return false;
    }
    if (phase === 'save') {
      if (switching) return false;
      closeGeneration++;
      const preference = allowPreferences ? document.querySelector<HTMLDialogElement>('#preferences[open]') : null;
      const focus = document.activeElement;
      const failures = workspaceEditor.saveFailures;
      const ready = performance.getEntriesByName('reading-ready').length && !hasBlockingDialog(preference);
      if (ready && !deps.commitFocusedTableCell()) return false;
      switching = {
        token,
        focus,
        failures,
        preference,
        wasInert: preference?.inert ?? false,
      };
      if (!ready) return false;
      document.body.inert = true;
      // 模态设置窗口会绕过祖先的 inert，恢复等待期间也要明确冻结它。
      if (preference) preference.inert = true;
    }
    if (switching?.token !== token) return false;
    let saved = false;
    // 工作区队列会展示并吸收异常，必须在任务内部明确记录成功。
    await enqueue(async () => {
      if (switching?.token !== token || workspaceEditor.saveFailures !== switching.failures) return;
      if (phase === 'save') {
        await deps.save();
      }
      saved = !workspaceEditor.hasPendingEdits && !hasUnsubmittedForm() && !hasBlockingDialog(switching.preference);
    });
    return saved && switching?.token === token && document.body.inert && !workspaceEditor.hasPendingEdits;
  });
  const movingCards = new Map<string, () => void>();
  window.reading.onCardMoveSave(async (token, cards) => {
    if (!cards) {
      const release = movingCards.get(token);
      movingCards.delete(token);
      release?.();
      return false;
    }
    if (switching || movingCards.has(token) || !performance.getEntriesByName('reading-ready').length) return false;
    const current = workspaceEditor.current?.note.id;
    if (current && cards.includes(current) && (hasBlockingDialog(null) || hasUnsubmittedForm())) return false;
    const lease = workspaceEditor.lockCardMove(cards, deps.commitFocusedTableCell);
    if (!lease) return false;
    movingCards.set(token, lease.release);
    // 发起者的工作区可能正等本次 IPC；不能在它的原队列上再排入本回执。
    return (await lease.save()) && movingCards.get(token) === lease.release;
  });

  window.reading.onCloseRequested(() => {
    if (switching) return;
    const generation = closeGeneration;
    if (!deps.commitFocusedTableCell()) return;
    for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) dialog.close();
    document.getElementById('move-picker')?.remove();
    void enqueue(async () => {
      if (generation !== closeGeneration) return;
      document.body.inert = true;
      try {
        await deps.save();
        if (generation !== closeGeneration) return;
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
        if (generation !== closeGeneration) return;
        window.reading.confirmClose();
        if (deps.zone) document.body.inert = false;
      } catch (error) {
        if (generation === closeGeneration) document.body.inert = false;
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
      workspaceEditor.hasPendingCurrentEdits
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

  // 合并同步期间高频到达的 study-changed / synced-content 通知，避免连续全量重刷树与计数。
  let studyBurstTimer: ReturnType<typeof setTimeout> | undefined;
  let studyBurst = { settings: false, relationsChanged: false, zonesChanged: false };
  window.reading.onStudyChanged((settings, relationsChanged, zonesChanged) => {
    studyBurst.settings = studyBurst.settings || Boolean(settings);
    studyBurst.relationsChanged = studyBurst.relationsChanged || Boolean(relationsChanged);
    studyBurst.zonesChanged = studyBurst.zonesChanged || Boolean(zonesChanged);
    if (studyBurstTimer) return;
    studyBurstTimer = setTimeout(() => {
      studyBurstTimer = undefined;
      const batch = studyBurst;
      studyBurst = { settings: false, relationsChanged: false, zonesChanged: false };
      void enqueue(async () => {
        if (deps.soloBrowser) {
          void browser.refresh();
          return;
        }
        if (deps.soloCard || deps.soloWindow) return;
        if (deps.hasZoneTree && (batch.zonesChanged || tree.byDueDate)) {
          await deps.refreshZoneTree();
          await deps.zoneTriage?.refreshQueue();
        }
        await deps.refreshStudyView(batch.settings);
        if (batch.relationsChanged) await deps.refreshAnchors();
      });
    }, 80);
  });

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

  let syncedBurstTimer: ReturnType<typeof setTimeout> | undefined;
  let syncedBurst: {
    applied: boolean;
    needsReset: boolean;
    parentIds: Set<string>;
    nodeIds: Set<string>;
    sawConfigOnly: boolean;
  } = { applied: false, needsReset: false, parentIds: new Set(), nodeIds: new Set(), sawConfigOnly: false };

  window.reading.onSyncedContent((applied, parentId, nodeId) => {
    if (applied) {
      syncedBurst.applied = true;
      if (parentId) syncedBurst.parentIds.add(parentId);
      else syncedBurst.needsReset = true;
      if (nodeId) syncedBurst.nodeIds.add(nodeId);
    } else {
      syncedBurst.sawConfigOnly = true;
    }
    if (syncedBurstTimer) return;
    syncedBurstTimer = setTimeout(() => {
      syncedBurstTimer = undefined;
      const batch = syncedBurst;
      syncedBurst = {
        applied: false,
        needsReset: false,
        parentIds: new Set(),
        nodeIds: new Set(),
        sawConfigOnly: false,
      };
      void enqueue(async () => {
        if (deps.soloBrowser) {
          void browser.refresh();
          return;
        }
        if (deps.soloCard) {
          if (batch.applied) await refreshStandaloneCard(true);
          return;
        }
        if (deps.soloWindow) return;
        if (batch.sawConfigOnly) {
          deps.setConfiguration(await deps.studyRequest('configGet'));
          deps.applyConfiguration();
        }
        if (batch.applied) {
          if (batch.needsReset) await tree.reset();
          else if (batch.parentIds.size) await tree.refresh([...batch.parentIds]);
          if (!deps.hasZoneTree && batch.nodeIds.size <= 16) {
            for (const id of batch.nodeIds) {
              const created = await request<Material | null>('get', { id });
              if (created) deps.recordCreation(created);
            }
          }
          await deps.refreshCounts();
          await deps.refreshRelations();
          await deps.refreshAnchors();
        } else {
          await deps.refreshCounts();
        }
        if (browser.visible) void browser.refresh();
      });
    }, 80);
  });
}
