/** 卡片浏览器装配与批量移动/删除/上下文菜单回调。 */
import { t } from '../core/i18n';
import type { ActionName, Material, NodeKind, TreeNode } from '../core/model';
import type { TrashRequest } from '../data/contracts';
import type { StudyRequest } from '../study/contracts';
import type { AskFn } from './ask-dialog';
import { CardBrowser } from './browser';
import { showContextMenu, type ContextMenuDeps } from './context-menu';
import { chooseMoveFolder, type MovePickerDeps } from './move-picker';
import type { StudySession } from './session';
import type { DirectoryTree } from './tree';
import type { UndoEntry } from './undo-stack';
import type { WorkspaceEditor } from './workspace-editor';

export interface AppBrowserDeps {
  browserZone: 'main' | 'review' | 'system';
  soloBrowser: boolean;
  el: <T extends HTMLElement>(id: string) => T;
  request: <T = any>(action: ActionName, payload?: any) => Promise<T>;
  studyRequest: StudyRequest;
  trashRequest: TrashRequest;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  save: () => Promise<void>;
  ask: AskFn;
  message: (text: string) => void;
  recordUndo: (entry: UndoEntry) => void;
  workspaceEditor: WorkspaceEditor;
  session: StudySession;
  tree: DirectoryTree;
  memoryTreeHost: HTMLDetailsElement;
  memoryTreeHome: HTMLElement | null;
  showRelations: (id: string | null) => Promise<void>;
  movePickerDeps: MovePickerDeps;
  contextMenuDeps: ContextMenuDeps;
  browserTrashContext: (row: { id: string; kind: NodeKind; deletedAt: string | null }, event: MouseEvent) => void;
  moveGroup: (
    ids: string[],
    parentId: string | null,
    peerId?: string,
    refresh?: boolean,
    allowCardParent?: boolean,
    afterPeer?: boolean,
  ) => Promise<void>;
  moveAsParent: (nodes: TreeNode[], target: TreeNode) => void;
  open: (id: string, source?: any, force?: boolean, treeScroll?: 'center' | 'preserve' | 'selected') => Promise<void>;
  emptyWorkspace: (text: string) => void;
  refreshAnchors: () => Promise<void>;
  refreshCounts: () => Promise<void>;
  refreshRelations: () => Promise<void>;
  applyDirectory: () => void;
}

export function createAppBrowser(deps: AppBrowserDeps): CardBrowser {
  let browserOrigin: string | null = null;

  const moveBrowserCards = async (ids: string[]) => {
    if (deps.browserZone === 'main')
      return chooseMoveFolder(deps.movePickerDeps, parentId => deps.moveGroup(ids, parentId));
    const folders = await deps.request<TreeNode[]>('zoneContainers', { zone: deps.browserZone });
    await chooseMoveFolder(
      deps.movePickerDeps,
      async containerId => {
        const byOrigin = new Map<string, string[]>();
        for (const id of ids) {
          const path = await deps.request<TreeNode[]>('zonePath', { zone: deps.browserZone, id });
          const origin = path.at(-1)?.parentId;
          if (!origin || origin === containerId) continue;
          const cards = byOrigin.get(origin) ?? [];
          cards.push(id);
          byOrigin.set(origin, cards);
        }
        if (!byOrigin.size) return;
        await deps.request('zoneMoveCards', {
          zone: deps.browserZone,
          containerId,
          cardIds: [...byOrigin.values()].flat(),
        });
        deps.recordUndo({
          run: async applied => {
            for (const [origin, cardIds] of byOrigin)
              await deps.request('zoneMoveCards', { zone: deps.browserZone, containerId: origin, cardIds });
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
    setEnabled: async (ids, enabled) => {
      if (!ids.length) return;
      await deps.save();
      const changes = await deps.studyRequest('setStudyEnabledBatch', { ids, enabled });
      if (changes.length)
        deps.recordUndo({
          run: async applied => {
            await deps.save();
            await deps.studyRequest('restoreStudyEnabledBatch', { changes });
            applied();
            await deps.refreshCounts();
            if (browser.visible) void browser.refresh();
          },
        });
      await deps.refreshCounts();
    },
    moveTree: (nodes, parentId, peerId, allowCardParent, afterPeer) => {
      if (deps.browserZone === 'main')
        void deps.enqueue(() =>
          deps.moveGroup(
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
      if (deps.browserZone === 'main') deps.moveAsParent(nodes, target);
    },
    move: moveBrowserCards,
    remove: async ids => {
      if (!ids.length) return;
      await deps.save();
      const { selected, roots } = await deps.request<{ selected: number; roots: TreeNode[] }>('removalRoots', { ids });
      if (!roots.length) return;
      const discards = new Set(
        roots.filter(note => browser.hasConflict(note.id) && !note.hasChildren).map(note => note.id),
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
      const removed = new Set<string>(),
        trashed: string[] = [];
      for (const note of roots) {
        try {
          if (discards.has(note.id)) {
            if ((await window.reading.syncDiscardContent(note.id)).status !== 'applied') continue;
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
        const menuDeps = deps.soloBrowser
          ? {
              ...deps.contextMenuDeps,
              showMovePicker: (node: TreeNode) => void deps.enqueue(() => moveBrowserCards([node.id])),
              focusInTree: {
                label:
                  deps.browserZone === 'review'
                    ? t('在复习树中聚焦')
                    : deps.browserZone === 'system'
                      ? t('在体系树中聚焦')
                      : t('在待办树中聚焦'),
                run: async (id: string) => {
                  if (deps.browserZone === 'review') await window.reading.openReviewWindow(id);
                  else if (deps.browserZone === 'system') await window.reading.openSystemWindow(id);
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
