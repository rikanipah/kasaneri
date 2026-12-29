/** 卡片浏览器装配与批量移动/删除/上下文菜单回调。 */
import { t } from '../../core/i18n';
import type { ActionName, Anchor, Material, NodeKind, StudyRequest, TrashRequest, TreeNode } from '../../core/model';
import type { AskFn } from '../primitives';
import { CardBrowser } from '../browser';
import { resolveEnrollmentMemory, showContextMenu, type ContextMenuDeps } from '../primitives';
import { chooseMoveFolder, type MovePickerDeps } from '../browser';
import type { StudySession } from './session';
import type { DirectoryTree } from '../trees';
import type { UndoEntry } from '../primitives';
import type { WorkspaceEditor } from './workspace-editor';

export interface AppBrowserDeps {
  flags: {
    browserZone: 'main' | 'review' | 'system';
    soloBrowser: boolean;
  };
  services: {
    el: <T extends HTMLElement>(id: string) => T;
    request: <T = unknown>(action: ActionName, payload?: unknown) => Promise<T>;
    studyRequest: StudyRequest;
    trashRequest: TrashRequest;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    ask: AskFn;
    message: (text: string) => void;
    recordUndo: (entry: UndoEntry) => void;
  };
  views: {
    workspaceEditor: WorkspaceEditor;
    session: StudySession;
    tree: DirectoryTree;
    memoryTreeHost: HTMLDetailsElement;
    memoryTreeHome: HTMLElement | null;
    showRelations: (id: string | null) => Promise<void>;
  };
  menus: {
    movePickerDeps: MovePickerDeps;
    contextMenuDeps: ContextMenuDeps;
    browserTrashContext: (row: { id: string; kind: NodeKind; deletedAt: string | null }, event: MouseEvent) => void;
  };
  actions: {
    moveGroup: (
      ids: string[],
      parentId: string | null,
      peerId?: string,
      refresh?: boolean,
      allowCardParent?: boolean,
      afterPeer?: boolean,
      report?: (moved: boolean) => void,
    ) => Promise<void>;
    moveAsParent: (nodes: TreeNode[], target: TreeNode) => void;
    open: (
      id: string,
      source?: Anchor,
      force?: boolean,
      treeScroll?: 'center' | 'preserve' | 'selected',
    ) => Promise<void>;
    emptyWorkspace: (text: string) => void;
  };
  refresh: {
    anchors: () => Promise<void>;
    counts: () => Promise<void>;
    relations: () => Promise<void>;
    applyDirectory: () => void;
  };
}

export function createAppBrowser(groupedDeps: AppBrowserDeps): CardBrowser {
  const deps = {
    ...groupedDeps.flags,
    ...groupedDeps.services,
    ...groupedDeps.views,
    ...groupedDeps.menus,
    ...groupedDeps.actions,
    refreshAnchors: groupedDeps.refresh.anchors,
    refreshCounts: groupedDeps.refresh.counts,
    refreshRelations: groupedDeps.refresh.relations,
    applyDirectory: groupedDeps.refresh.applyDirectory,
  };
  let browserOrigin: string | null = null;

  let runningBatch = false;
  async function runBatch<T>(
    write: () => Promise<T>,
    isCancelled: (result: T) => boolean = result => Array.isArray(result) && !result.length,
  ): Promise<T> {
    if (runningBatch) throw Error(t('批量操作正在进行。'));
    const cancel = deps.el<HTMLButtonElement>('browser-cancel-batch');
    const status = deps.el('browser-batch-status');
    runningBatch = true;
    let pending = true;
    let cancelled = false;
    cancel.hidden = status.hidden = cancel.disabled = false;
    status.textContent = t('取消将撤回本批全部修改。');
    cancel.onclick = async () => {
      if (!pending || cancel.disabled) return;
      cancel.disabled = true;
      try {
        const accepted = await window.reading.cancelBrowserBatch();
        cancelled = accepted;
        if (pending) status.textContent = accepted ? t('正在取消，等待整批回滚…') : t('正在提交，无法取消。');
      } catch (error) {
        if (!pending) return;
        cancel.disabled = false;
        status.textContent = error instanceof Error ? error.message : String(error);
      }
    };
    try {
      const result = await write();
      if (isCancelled(result) && cancelled) deps.message(t('已取消'));
      return result;
    } finally {
      pending = runningBatch = false;
      cancel.onclick = null;
      cancel.hidden = status.hidden = true;
    }
  }

  const recordBatchUndo = (ids: string[], changes: unknown[]) => {
    if (!changes.length) return;
    deps.recordUndo({
      cardIds: [...ids],
      run: async applied => {
        await deps.save();
        await deps.studyRequest('restoreStudyEnabledBatch', { changes });
        applied();
        await deps.refreshCounts();
        if (browser.visible) void browser.refresh();
      },
    });
  };

  const activeZone = () => browser.currentZone?.() ?? deps.browserZone;

  const runMoveGroup = async (
    ids: string[],
    parentId: string | null,
    peerId?: string,
    includeFolders?: boolean,
    allowCardParent?: boolean,
    afterPeer?: boolean,
  ): Promise<void> => {
    await runBatch(
      async () => {
        let moved = false;
        await deps.moveGroup(ids, parentId, peerId, includeFolders, allowCardParent, afterPeer, result => {
          moved = result;
        });
        return moved;
      },
      result => !result,
    );
  };

  const moveBrowserCards = async (ids: string[]) => {
    const zone = activeZone();
    if (zone === 'main' || zone === 'all')
      return chooseMoveFolder(deps.movePickerDeps, parentId => runMoveGroup(ids, parentId));
    const folders = await deps.request<TreeNode[]>('zoneContainers', { zone });
    await chooseMoveFolder(
      deps.movePickerDeps,
      async containerId => {
        const byOrigin = new Map<string, string[]>();
        for (const id of ids) {
          const path = await deps.request<TreeNode[]>('zonePath', { zone, id });
          const origin = path.at(-1)?.parentId;
          if (!origin || origin === containerId) continue;
          const cards = byOrigin.get(origin) ?? [];
          cards.push(id);
          byOrigin.set(origin, cards);
        }
        if (!byOrigin.size) return;
        await deps.request('zoneMoveCards', {
          zone,
          containerId,
          cardIds: [...byOrigin.values()].flat(),
        });
        deps.recordUndo({
          run: async applied => {
            for (const [origin, cardIds] of byOrigin)
              await deps.request('zoneMoveCards', { zone, containerId: origin, cardIds });
            applied();
            void browser.refresh();
          },
        });
        void browser.refresh();
      },
      { folders, excluded: new Set(), root: false },
    );
  };

  const browser = new CardBrowser(deps.el('card-browser'), deps.el('browser-rule'), deps.el('browser-filters'), {
    run: deps.enqueue,
    beforeOpen: async () => {
      await deps.save();
      if (deps.session.study) await deps.session.stop();
      browserOrigin = deps.workspaceEditor.current?.note.id || null;
    },
    beforeQuery: deps.save,
    reviewMemory: id => {
      void deps.showRelations(id).catch(error => deps.message(error.message || String(error)));
      return deps.memoryTreeHost;
    },
    openWindow: id => void deps.request('cardWindow', { id }).catch(() => {}),
    setRetention: async (ids, hold) => {
      const apply = async (next: boolean, undoGroup?: string) => {
        await deps.save();
        return deps.studyRequest('setRetentionBatch', { ids, hold: next, undoGroup });
      };
      const refresh = async () => {
        await deps.refreshCounts();
        await deps.tree.refreshOpenBranches();
        if (deps.session.study) {
          await deps.session.refreshSnapshot();
          await deps.session.present();
        }
      };
      const group = await runBatch(
        () => apply(hold),
        result => !result,
      );
      if (!group) return;
      deps.recordUndo({
        cardIds: ids,
        run: async applied => {
          await apply(!hold, group);
          applied();
          await refresh();
          if (browser.visible) await browser.refresh();
        },
      });
      await refresh();
    },
    setEnabled: async (ids, enabled) => {
      if (!ids.length) return;
      await deps.save();
      let decisions: Record<string, 'preserve' | 'new'> | undefined;
      if (enabled) {
        const plan = await resolveEnrollmentMemory(deps.studyRequest, ids);
        if (plan.cancel) return false;
        if (Object.keys(plan.decisions).length) decisions = plan.decisions;
      }
      const changes = await runBatch(() =>
        deps.studyRequest('setStudyEnabledBatch', {
          ids,
          enabled,
          ...(decisions ? { decisions } : {}),
        }),
      );
      if (!changes.length) return false;
      recordBatchUndo(ids, changes);
      await deps.refreshCounts();
    },
    resetTodo: async ids => {
      if (ids.length < 2) return false;
      const remember = await deps.contextMenuDeps.services.confirmTodoReset(
        true,
        t('将选中的 {0} 张卡片重置为新待办？保留优先度、历史记录与复习状态。', ids.length),
      );
      if (!remember) return false;
      await deps.save();
      const changes = await runBatch(() => deps.studyRequest('resetTodoMemory', { ids }));
      if (!changes.length) return false;
      recordBatchUndo(ids, changes);
      await deps.refreshCounts();
      await remember();
      deps.message(t('已重置卡片待办数据，可按 Ctrl+Z 撤销。'));
      return true;
    },
    moveTree: (nodes, parentId, peerId, allowCardParent, afterPeer) => {
      if (activeZone() === 'main')
        void deps.enqueue(() =>
          runMoveGroup(
            nodes.map(node => node.id),
            parentId,
            peerId,
            true,
            allowCardParent,
            afterPeer,
          ),
        );
    },
    moveAsParent: (nodes, target) => {
      if (activeZone() === 'main') deps.moveAsParent(nodes, target);
    },
    move: moveBrowserCards,
    remove: async ids => {
      if (!ids.length) return;
      await deps.save();
      const { selected, roots } = await deps.request<{ selected: number; roots: TreeNode[] }>('removalRoots', { ids });
      if (!roots.length) return;
      const discards = new Map(
        roots
          .filter(note => browser.hasConflict(note.id) && !note.hasChildren)
          .map(note => [note.id, browser.conflictHeads(note.id)] as const),
      );
      const confirmed = await deps.ask(
        t('删除卡片'),
        '',
        t('删除选中的 ') +
          roots.length +
          t(' 张卡片') +
          (roots.length < selected ? t('（其中 {0} 张是子卡片，随父级一起删除）', selected - roots.length) : '') +
          (discards.size
            ? t('？冲突卡片会写入删除版本。Ctrl+Z 仅恢复移入垃圾桶的卡片。')
            : t('？删除后可 Ctrl+Z 撤销。')),
      );
      if (!confirmed) return;
      if (ids.length > 1 && discards.size) {
        const current = await deps.request<{ roots: TreeNode[] }>('removalRoots', { ids });
        const expected = new Set(roots.map(node => node.id));
        if (current.roots.length !== expected.size || current.roots.some(node => !expected.has(node.id)))
          throw Error(t('卡片状态已变化，请重新确认。'));
      }
      const removed = new Set<string>(),
        trashed: string[] = [];
      if (ids.length > 1 && !discards.size) {
        const deleted = await runBatch(() =>
          deps.trashRequest('removeSelection', { ids, roots: roots.map(node => node.id) }),
        );
        for (const id of deleted) {
          deps.workspaceEditor.forgetDraft(id);
          trashed.push(id);
          removed.add(id);
        }
      } else
        for (const note of roots) {
          try {
            if (discards.has(note.id)) {
              if ((await window.reading.syncDiscardContent(note.id, discards.get(note.id))).status !== 'applied')
                continue;
            } else {
              await deps.trashRequest('remove', { id: note.id });
              trashed.push(note.id);
            }
            deps.workspaceEditor.forgetDraft(note.id);
            removed.add(note.id);
          } catch {}
        }
      if (!removed.size) return;
      const parents = roots.filter(node => removed.has(node.id)).map(node => node.parentId);
      if (trashed.length)
        deps.recordUndo({
          run: async applied => {
            await deps.save();
            for (const id of trashed) await deps.trashRequest('trashRestore', { id });
            applied();
            await deps.refreshAnchors();
            await deps.tree.refresh(parents);
            await deps.refreshCounts();
            if (deps.session.study) {
              await deps.session.refreshSnapshot();
              await deps.session.present();
            }
            if (browser.visible) void browser.refresh();
          },
        });
      if (deps.workspaceEditor.current && !(await deps.request('get', { id: deps.workspaceEditor.current.note.id })))
        deps.emptyWorkspace(t('从待办树中选择卡片。'));
      await deps.refreshAnchors();
      await deps.tree.refresh(parents);
      await deps.refreshCounts();
      if (deps.session.study) {
        await deps.session.refreshSnapshot();
        await deps.session.present();
      }
      await deps.refreshRelations();
      if (browser.visible) void browser.refresh();
      deps.message(
        t(
          trashed.length === removed.size ? '已删除 {0} 张卡片，可按 Ctrl+Z 撤销。' : '已删除 {0} 张卡片。',
          removed.size,
        ),
      );
    },
    context: (row, event) =>
      void deps.enqueue(async () => {
        await deps.save();
        if (row.deletedAt) {
          deps.browserTrashContext(row, event);
          return;
        }
        const note = await deps.request<Material>('get', { id: row.id });
        if (!note) return;
        const zone = activeZone();
        const menuDeps = deps.soloBrowser
          ? {
              ...deps.contextMenuDeps,
              showMovePicker: (node: TreeNode) => void deps.enqueue(() => moveBrowserCards([node.id])),
              focusInTree: {
                label:
                  zone === 'review'
                    ? t('在复习树中聚焦')
                    : zone === 'system'
                      ? t('在体系树中聚焦')
                      : t('在待办树中聚焦'),
                run: async (id: string) => {
                  if (zone === 'review') await window.reading.openReviewWindow(id);
                  else if (zone === 'system') await window.reading.openSystemWindow(id);
                  else await window.reading.focusTodoCard(id);
                },
              },
            }
          : deps.contextMenuDeps;
        showContextMenu(
          menuDeps,
          note,
          event,
          true,
          browser.hasConflict(row.id) ? [['冲突文件…', () => void browser.openConflict(row.id)]] : [],
        );
      }),
    contentChanged: async id => {
      deps.workspaceEditor.forgetDraft(id);
      if (deps.workspaceEditor.current?.note.id === id) await deps.open(id, undefined, true);
      await deps.refreshCounts();
    },
    closed: async () => {
      if (deps.soloBrowser) {
        window.reading.closeCardWindow();
        return;
      }
      if (!deps.workspaceEditor.current && browserOrigin && (await deps.request('get', { id: browserOrigin })))
        await deps.open(browserOrigin);
      browserOrigin = null;
    },
    closeLabel: deps.soloBrowser ? t('关闭窗口') : t('回到编辑'),
    visibility: visible => {
      document.body.classList.toggle('browser-open', visible);
      deps.el('open-browser').classList.toggle('is-active', visible);
      deps.el('open-browser').setAttribute('aria-pressed', String(visible));
      if (
        !visible &&
        !deps.soloBrowser &&
        deps.memoryTreeHome &&
        deps.memoryTreeHost.parentElement !== deps.memoryTreeHome
      ) {
        deps.memoryTreeHome.append(deps.memoryTreeHost);
        void deps.refreshRelations();
      }
      deps.applyDirectory();
    },
  });

  return browser;
}
