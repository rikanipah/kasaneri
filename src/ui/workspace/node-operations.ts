/** 节点搬移、拖为父级、删除撤销与外部启动命令协调逻辑。 */
import { t } from '../../core/i18n';
import type {
  Anchor,
  DirectoryMoveRequest,
  LaunchRequest,
  Material,
  StudyRequest,
  StudySnapshot,
  TrashRequest,
  TreeNode,
} from '../../core/model';
import type { Draft } from '../primitives';
import type { StudySession } from './session';
import type { UndoEntry } from '../primitives';
import type { WorkspaceEvent } from './events';

export interface NodeOperationsDeps {
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    directoryMove: DirectoryMoveRequest;
    trashRequest: TrashRequest;
    studyRequest: StudyRequest;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    open: (
      id: string,
      source?: Anchor,
      force?: boolean,
      treeScroll?: 'center' | 'preserve' | 'selected',
    ) => Promise<void>;
    ask: (heading: string, initial: string, description?: string) => Promise<string | null>;
    message: (text: string) => void;
    recordUndo: (entry: UndoEntry) => void;
  };
  views: {
    session: StudySession;
    tree: {
      nodes: Map<string, TreeNode>;
      refresh: (ids: Array<string | null>, extra?: string | null) => Promise<void>;
      reveal: (id: string) => Promise<void>;
      selectMany: (ids: string[]) => void;
    };
    browser: { readonly visible: boolean; refresh: () => void };
  };
  editor: {
    currentDraft: () => Draft | null;
    clearWorkspace: () => void;
    emptyWorkspace: (text: string) => void;
    forgetDraft: (id: string) => void;
    renderBreadcrumbs: (note: Material) => Promise<void>;
  };
  state: {
    confirmDelete: () => boolean;
    activeFolderId: () => string | null;
    setActiveFolderId: (id: string | null) => void;
  };
  refresh: {
    emit: (event: WorkspaceEvent) => Promise<void>;
  };
}

export function createNodeOperations(groupedDeps: NodeOperationsDeps) {
  const deps = {
    ...groupedDeps.services,
    ...groupedDeps.views,
    ...groupedDeps.editor,
    ...groupedDeps.state,
    emit: groupedDeps.refresh.emit,
  };
  async function loadLaunch(id: string): Promise<LaunchRequest | undefined> {
    const note = await deps.request<Material>('get', { id });
    return note.metadata?.launch as LaunchRequest | undefined;
  }

  async function launchCurrent(id: string): Promise<void> {
    try {
      const launch = await loadLaunch(id);
      if (!launch) return;
      const result = await window.reading.launch(launch);
      deps.message(result.ok ? t('已启动：{0}', launch.command) : t('未能启动'));
    } catch (error) {
      deps.message(error instanceof Error ? error.message : String(error));
    }
  }

  async function setLaunch(id: string): Promise<void> {
    const launch = await loadLaunch(id);
    const value = await deps.ask(t('启动程序'), launch?.command || 'cmd', '');
    if (value === null) return;
    const command = value.trim() || 'cmd';
    await deps.request('nodeMetadata', { id, patch: { launch: { command } } });
    deps.message(t('已保存启动命令：{0}', command));
  }

  async function refreshMovedNode(
    id: string,
    previous: string | null,
    parentId: string | null,
    otherParents: Array<string | null> = [],
    refreshAnchors = false,
  ): Promise<void> {
    await deps.tree.refresh([previous, parentId, ...otherParents]);
    await deps.tree.reveal(id);
    const current = deps.currentDraft();
    if (current) {
      const live = await deps.request<Material | null>('get', { id: current.note.id });
      if (live) {
        current.note = live;
        deps.setActiveFolderId(live.folderId);
        await deps.renderBreadcrumbs(live);
      }
    }
    await deps.emit({ type: 'relations:changed', refreshAnchors });
  }

  async function moveNode(node: TreeNode, parentId: string | null): Promise<void> {
    await deps.save();
    const live = await deps.request<Material | null>('get', { id: node.id });
    if (!live) throw Error(t('卡片已删除。'));
    const previous = live.parentId;
    if (previous === parentId) return;
    const { converted, nameUndo } = await deps.directoryMove('move', { id: node.id, parentId });
    deps.recordUndo({
      run: async applied => {
        await deps.save();
        await deps.directoryMove('restoreMove', {
          id: node.id,
          parentId: previous,
          expectedParentId: parentId,
          ...(converted ? { converted } : {}),
          ...(nameUndo ? { nameUndo } : {}),
        });
        applied();
        await refreshMovedNode(node.id, parentId, previous, [], !!converted?.length);
        deps.message(t('已把「{0}」移回原处。', node.title));
      },
    });
    await refreshMovedNode(node.id, previous, parentId, [], !!converted?.length);
  }

  async function moveGroup(
    ids: string[],
    parentId: string | null,
    peerId?: string,
    includeFolders = false,
    allowCardParent = false,
    afterPeer = false,
    report?: (moved: boolean) => void,
  ): Promise<void> {
    await deps.save();
    const {
      moved: previous,
      order,
      converted,
    } = await deps.directoryMove('moveCards', {
      ids,
      parentId,
      peerId,
      includeFolders,
      allowCardParent,
      afterPeer,
    });
    if (!previous.length) {
      report?.(false);
      return;
    }
    const [first, ...others] = previous;
    const refresh = async () => {
      await refreshMovedNode(
        first.id,
        first.parentId,
        parentId,
        others.map(item => item.parentId),
        !!converted?.length,
      );
      if (ids.length > 1 && includeFolders) deps.tree.selectMany(ids);
      if (deps.browser.visible) void deps.browser.refresh();
    };
    deps.recordUndo({
      run: async applied => {
        await deps.save();
        await deps.directoryMove('restoreMovedCards', {
          previous,
          order,
          expectedParentId: parentId,
          ...(converted ? { converted } : {}),
        });
        applied();
        await refresh();
      },
    });
    await refresh();
    report?.(true);
  }

  function moveAsParent(nodes: TreeNode[], target: TreeNode): void {
    const dragged = nodes[0];
    if (!dragged || nodes.length !== 1 || dragged.id === target.id) return;
    void deps.enqueue(async () => {
      await deps.save();
      const draggedParent = dragged.parentId;
      const targetParent = target.parentId;
      if (targetParent === dragged.id) return;
      const { undo } = await deps.directoryMove('moveAsParent', {
        dragged: { id: dragged.id, parentId: draggedParent },
        target: { id: target.id, parentId: targetParent },
      });
      if (!undo) return;
      const refresh = async () => {
        await deps.tree.refresh([draggedParent, targetParent, dragged.id, target.id]);
        await deps.tree.reveal(dragged.id);
        const current = deps.currentDraft();
        if (current) {
          const live = await deps.request<Material | null>('get', { id: current.note.id });
          if (live) {
            current.note = live;
            deps.setActiveFolderId(live.folderId);
            await deps.renderBreadcrumbs(live);
          }
        }
        await deps.emit({ type: 'relations:changed', refreshAnchors: !!undo.converted?.length });
        if (deps.browser.visible) void deps.browser.refresh();
      };
      deps.recordUndo({
        run: async applied => {
          await deps.save();
          await deps.directoryMove('restoreParentMove', undo);
          applied();
          await refresh();
        },
      });
      await refresh();
    });
  }

  async function refreshAfterDirectoryRemoval(parentIds: Array<string | null>): Promise<void> {
    const draft = deps.currentDraft();
    const live = draft ? await deps.request<Material | null>('get', { id: draft.note.id }) : null;
    const currentRemoved = !!draft && !live;
    if (currentRemoved) {
      deps.forgetDraft(draft.note.id);
      if (deps.session.study) deps.clearWorkspace();
      else deps.emptyWorkspace(t('从待办树中选择卡片。'));
    }
    await deps.tree.refresh(parentIds);
    if (live && draft && deps.currentDraft() === draft) {
      draft.note = live;
      deps.setActiveFolderId(live.folderId);
      await deps.renderBreadcrumbs(live);
    } else {
      const folderId = deps.activeFolderId();
      if (folderId && !deps.tree.nodes.has(folderId) && !(await deps.request('get', { id: folderId }))) {
        deps.setActiveFolderId(null);
      }
    }
    if (deps.session.study) {
      const previous = deps.session.study;
      const keepTemporaryCard = previous.mode === 'reading' && !!live && live.id !== previous.item?.id;
      deps.session.study = await deps.studyRequest('reviewRefresh', { sessionId: previous.sessionId });
      if (currentRemoved || (!keepTemporaryCard && deps.session.study?.item?.id !== previous.item?.id)) {
        await deps.session.present();
      } else deps.session.applyPresentation();
    }
    await deps.emit({ type: 'relations:changed', refreshAnchors: true });
    if (deps.browser.visible) void deps.browser.refresh();
  }

  async function remove(node: TreeNode, mode: 'single' | 'branch' = 'branch'): Promise<void> {
    if (deps.confirmDelete()) {
      const title =
        node.kind === 'folder'
          ? t(mode === 'single' ? '仅删除文件夹' : '删除整个文件夹')
          : t(mode === 'single' ? '仅删除此卡' : '删除全部卡片');
      const detail = !node.hasChildren
        ? ''
        : mode === 'single'
          ? t(
              node.parentId === null
                ? '子级会保留并移到上一级，其中的卡片会移入「默认」。'
                : '子级会保留并移到上一级。',
            )
          : t('里面的内容会一起进垃圾桶，恢复时整棵子树一起回来。');
      const confirmed = await deps.ask(
        title,
        '',
        t('删除「{0}」？{1}可撤销（Ctrl+Z）或到垃圾桶恢复。', node.title, detail),
      );
      if (!confirmed) return;
    }
    await deps.enqueue(async () => {
      await deps.save();
      const result = await deps.trashRequest('remove', { id: node.id, mode });
      deps.forgetDraft(node.id);
      deps.recordUndo({
        run: async applied => {
          await deps.save();
          const restored = await deps.trashRequest('trashRestore', { id: node.id });
          applied();
          await deps.emit({
            type: 'nodes:changed',
            ids: [null, restored.parentId, result.destinationId, node.id],
            refreshAnchors: true,
          });
          await deps.tree.reveal(node.id);
          if (deps.session.study) {
            deps.session.study =
              (await deps.studyRequest('reviewFocus', { id: node.id }).catch(() => null)) ??
              (await deps.request<StudySnapshot>('reviewRefresh'));
            await deps.session.present();
            if (deps.session.study?.item?.id !== node.id) await deps.open(node.id, undefined, true);
            await deps.tree.reveal(node.id);
          } else if (!deps.currentDraft() && node.kind !== 'folder') {
            await deps.open(node.id, undefined, false, 'preserve');
          }
          await deps.emit({ type: 'relations:changed' });
          if (deps.browser.visible) void deps.browser.refresh();
          deps.message(t('已撤销删除：「{0}」', restored.title));
        },
      });
      await refreshAfterDirectoryRemoval([null, node.parentId, result.destinationId]);
    });
  }

  async function clear(node: TreeNode): Promise<void> {
    if (deps.confirmDelete()) {
      const confirmed = await deps.ask(
        t('清空文件夹'),
        '',
        t('清空「{0}」？其中的内容会移入回收站，可整体撤销或到垃圾桶恢复。', node.title),
      );
      if (!confirmed) return;
    }
    await deps.enqueue(async () => {
      await deps.save();
      const result = await deps.trashRequest('clearFolder', { id: node.id });
      if (!result.cleared) {
        deps.message(t('「{0}」已是空的。', node.title));
        return;
      }
      deps.recordUndo({
        run: async applied => {
          await deps.save();
          const restored = await deps.trashRequest('trashRestore', {
            id: node.id,
            ...(result.deletedAt === null ? {} : { batchStamp: result.deletedAt }),
          });
          applied();
          await deps.emit({ type: 'nodes:changed', ids: [null, node.id, restored.parentId], refreshAnchors: true });
          await refreshAfterDirectoryRemoval([null, node.id]);
          deps.message(t('已撤销清空：「{0}」', restored.title || node.title));
        },
      });
      await refreshAfterDirectoryRemoval([null, node.id]);
      deps.message(t('已清空「{0}」：{1} 项移入回收站。', node.title, result.cleared));
    });
  }

  return {
    loadLaunch,
    launchCurrent,
    setLaunch,
    moveNode,
    refreshMovedNode,
    moveGroup,
    moveAsParent,
    refreshAfterDirectoryRemoval,
    remove,
    clear,
  };
}
