/** 主工作区刷新与面板控制器：装配统计、垃圾桶、右键菜单、配置面板与卡片浏览器。 */
import { t } from '../../core/i18n';
import type { NodeKind, TreeNode } from '../../core/model';
import { mountLibrarySwitcher, mountSyncIndicator, TrashDialog } from '../preferences';
import type { ContextMenuDeps } from '../primitives';
import { showBrowserTrashContext, showContextMenu } from '../primitives';
import { StatisticsDialog } from '../statistics';
import { mountZoneShell } from '../trees';
import { openDiary } from './node-actions';
import { createAppBrowser } from './app-browser';
import { createAppPanels } from './app-panels';
import type { CardEditorLayer } from './card-controller';
import type { WorkspaceCore } from './kernel-state';
import { installScrollbarSizing } from './scrollbar-sizing';
import type { TreesLayer } from './trees-controller';

export interface ShellLayer {
  readonly statistics: StatisticsDialog;
  readonly trash: TrashDialog;
  readonly openCardInfo: (id: string) => Promise<void>;
  readonly openStatistics: (folderId?: string) => Promise<void>;
  readonly refreshRelations: () => Promise<void>;
  readonly refreshZoneTree: () => Promise<void>;
  readonly panels: ReturnType<typeof createAppPanels>;
  readonly contextMenuDeps: ContextMenuDeps;
  readonly contextMenu: (
    node: TreeNode | null,
    event: MouseEvent,
    inBrowser?: boolean,
    extra?: Array<[string, () => void]>,
  ) => void;
  readonly browserTrashContext: (
    row: { id: string; kind: NodeKind; deletedAt: string | null },
    event: MouseEvent,
  ) => void;
  readonly browser: ReturnType<typeof createAppBrowser>;
}

/** 装配统计/回收站弹窗、上下文菜单、配置面板与卡片浏览器。 */
export function mountRefreshController(k: WorkspaceCore, card: CardEditorLayer, trees: TreesLayer): ShellLayer {
  const { $, request, studyRequest, trashRequest, enqueue, message } = k;
  const {
    workspaceEditor,
    session,
    editorMount,
    undo,
    outline,
    relationsPanel,
    cardTags,
    relations,
    nodeOps,
    movePickerDeps,
    refreshAnchors,
    renderBreadcrumbs,
    showSelectionMenu,
    showMovePicker,
    newNode,
  } = card;
  const { tree, zoneTree, zoneTriage } = trees;
  const save = () => workspaceEditor.save();

  const statistics = new StatisticsDialog(request, change => {
    undo.recordUndo({
      run: async applied => {
        await save();
        await studyRequest('setPrerequisite', { ...change, mode: change.expected, expected: change.mode });
        applied();
        await k.bus.emit({ type: 'prerequisites:changed' });
      },
    });
    void enqueue(() => k.bus.emit({ type: 'prerequisites:changed' }));
  });

  const trash = new TrashDialog(
    trashRequest,
    request,
    (id, parentId) =>
      void enqueue(() => k.bus.emit({ type: 'nodes:changed', ids: [null, parentId, id], refreshAnchors: true })),
  );

  const openCardInfo = async (id: string) => {
    try {
      await enqueue(save);
      await statistics.openCard(id);
    } catch (error) {
      message((error as Error).message);
    }
  };

  const openStatistics = async (folderId?: string) => {
    try {
      await enqueue(save);
      await window.reading.openStatisticsWindow(folderId ?? null, k.windowFlags.mode === 'main' ? 'reading' : 'review');
    } catch (error) {
      message((error as Error).message);
    }
  };

  const refreshRelations = () => {
    const id = browser.visible
      ? browser.reviewMemoryCardId()
      : !k.soloCard && workspaceEditor.current !== null && workspaceEditor.current.note.kind !== 'folder'
        ? workspaceEditor.current.note.id
        : null;
    return relationsPanel.show(id);
  };

  const refreshZoneTree = async () => {
    await tree.refreshOpenBranches();
    if (k.activeReviewDeckId && zoneTree) {
      const path = await zoneTree.request<TreeNode[]>('directoryPath', { id: k.activeReviewDeckId });
      if (!path.length) k.activeReviewDeckId = undefined;
    }
    await zoneTriage?.refreshContainers();
    const current = workspaceEditor.current;
    if (current) await renderBreadcrumbs(current.note);
  };

  const panels = createAppPanels({
    flags: {
      zone: k.zone,
      soloBrowser: k.soloBrowser,
      soloCard: k.soloCard,
      soloWindow: k.soloWindow,
      hasZoneTree: !!zoneTree,
      zoneCounts: zoneTree?.counts,
    },
    services: { el: $, request, studyRequest, enqueue, save, message, recordUndo: undo.recordUndo },
    views: {
      workspaceEditor,
      session,
      tree,
      browser: () => browser,
      outline,
      relationsPanel,
      statistics,
      cardTags,
    },
    state: {
      getConfiguration: () => k.configuration,
      setConfiguration: next => {
        k.configuration = next;
      },
      getDirectoryCollapsed: () => k.directoryCollapsed,
      setDirectoryCollapsed: next => {
        k.directoryCollapsed = next;
      },
      getDirectoryTypes: () => k.directoryTypes,
      applyEditorFontSize: editorMount.applyEditorFontSize,
      patchCardFlags: k.patchCardFlags,
      applyCardBadge: k.applyCardBadge,
    },
    actions: {
      open: editorMount.open,
      setReturnCard: editorMount.setReturnCard,
      openCardInfo,
      pickDirectCard: relations.pickDirectCard,
      refreshAfterLink: relations.refreshAfterLink,
      refreshOcclusionViews: relations.refreshOcclusionViews,
      refreshZoneTree,
      refreshRelations,
    },
  });

  const contextMenuDeps = {
    services: {
      ask: k.ask,
      async confirmTodoReset(batch: boolean, description: string) {
        const key = batch ? 'confirmBatchTodoReset' : 'confirmTodoReset';
        let remember = false;
        if (k.configuration.settings[key] !== false) {
          const accepted = await k.ask(t('重置卡片待办数据'), '', description, {
            acceptLabel: t('重置'),
            onDontAsk: async () => {
              remember = true;
            },
          });
          if (!accepted) return null;
        }
        // 重置成功且已登记撤销后才记住偏好，取消或保存失败不会关闭下次提示。
        return async () => {
          if (!remember) return;
          const latest = await studyRequest('configGet');
          k.configuration = await studyRequest('configSave', {
            settings: { ...latest.settings, [key]: false },
            shortcuts: latest.shortcuts,
          });
          panels.applyConfiguration();
        };
      },
      request,
      studyRequest,
      enqueue,
      save,
      message,
      recordUndo: undo.recordUndo,
      dropCardUndo: (cardId: string) => undo.dropCardUndo(cardId),
    },
    views: {
      currentCardId: () => workspaceEditor.current?.note.id ?? null,
      gradeTreeReading:
        k.windowFlags.mode === 'main' && !k.soloWindow
          ? (id: string, action: 'read' | 'later' | 'dismiss') => session.gradeTree(id, action)
          : undefined,
      session,
      tree: { selectedForMove: (node: TreeNode) => tree.selectedForMove(node) },
      focusInTree: k.soloCard
        ? null
        : {
            label:
              k.windowFlags.mode === 'review'
                ? t('在复习树中聚焦')
                : k.windowFlags.mode === 'system'
                  ? t('在体系树中聚焦')
                  : t('在待办树中聚焦'),
            run: async (id: string) => {
              await tree.reveal(id);
              await editorMount.open(id);
            },
          },
      treeRefresh: (parentId: string | null) => tree.refresh([parentId]),
      browser: {
        get visible() {
          return browser.visible;
        },
        refresh: () => browser.refresh(),
        hasConflict: (id: string) => browser.hasConflict(id),
        openConflict: (id: string) => browser.openConflict(id),
      },
    },
    nodes: {
      showSelectionMenu,
      showMovePicker,
      setActiveFolder: (id: string | null) => {
        k.activeFolderId = id;
      },
      newNode: (
        kind: 'folder' | 'topic' | 'material' | 'cloze',
        parentId: string | null,
        content?: Parameters<typeof newNode>[2],
        anchor?: Parameters<typeof newNode>[3],
        options?: Parameters<typeof newNode>[4],
      ) => newNode(kind, parentId, content, anchor, options),
      rename: (node: TreeNode) => editorMount.rename(node),
      remove: nodeOps.remove,
      clear: nodeOps.clear,
      open: editorMount.open,
    },
    actions: {
      openStatistics,
      openCardInfo,
      prerequisiteItems: (id: string) => panels.cardMenus.prerequisiteItems(id),
      createRelated: (id: string, relation: 'parent' | 'child' | 'sibling') =>
        panels.cardMenus.createRelated(id, relation),
      convertToRelated: (id: string) => panels.cardMenus.convertToRelated(id),
      launchCurrent: nodeOps.launchCurrent,
      setLaunch: nodeOps.setLaunch,
      loadLaunch: nodeOps.loadLaunch,
      openTerminal: (cwd?: string) => k.terminal.open(cwd),
    },
    refresh: {
      counts: () => panels.refreshCounts(),
      anchors: refreshAnchors,
      relations: refreshRelations,
      patchCardFlags: k.patchCardFlags,
      applyCardBadge: k.applyCardBadge,
    },
  };

  const contextMenu = (
    node: TreeNode | null,
    event: MouseEvent,
    inBrowser = false,
    extra: Array<[string, () => void]> = [],
  ) => showContextMenu(contextMenuDeps, node, event, inBrowser, extra);

  const browserTrashContext = (row: { id: string; kind: NodeKind; deletedAt: string | null }, event: MouseEvent) =>
    showBrowserTrashContext(contextMenuDeps, row, event);

  const browser = createAppBrowser({
    flags: { browserZone: k.windowFlags.browseZone, soloBrowser: k.soloBrowser },
    services: {
      el: $,
      request,
      studyRequest,
      trashRequest,
      enqueue,
      save,
      ask: k.ask,
      message,
      recordUndo: undo.recordUndo,
    },
    views: {
      workspaceEditor,
      session,
      tree,
      memoryTreeHost: card.memoryTreeHost,
      memoryTreeHome: k.memoryTreeHome,
      showRelations: id => relationsPanel.show(id),
    },
    menus: {
      movePickerDeps,
      contextMenuDeps,
      browserTrashContext,
    },
    actions: {
      moveGroup: nodeOps.moveGroup,
      moveAsParent: nodeOps.moveAsParent,
      open: editorMount.open,
      emptyWorkspace: editorMount.emptyWorkspace,
    },
    refresh: {
      anchors: refreshAnchors,
      counts: panels.refreshCounts,
      relations: refreshRelations,
      applyDirectory: panels.applyDirectory,
    },
  });

  mountZoneShell({
    flags: { mode: k.windowFlags.mode, zone: k.zone },
    services: { enqueue, save, shortcutTitle: k.shortcutTitle },
    state: {
      focusedFolder: () => k.activeFolderId || undefined,
      activeReviewDeck: () => k.activeReviewDeckId,
      focusedCard: () =>
        session.study?.item?.id ||
        workspaceEditor.current?.note.id ||
        (tree.selectedNode()?.kind !== 'folder' ? tree.selectedNode()?.id : null) ||
        null,
    },
    actions: {
      openDiary: () => openDiary(card.nodeActionsDeps),
      toggleDirectory: panels.toggleDirectory,
      toggleReviewSession: async () => {
        if (!session.study) zoneTriage?.stop();
        await session.toggle('cards', k.activeReviewDeckId);
      },
      toggleReadingSession: () => session.toggle('reading', k.activeFolderId || undefined),
      openStatistics,
      openTrash: () => trash.open(),
      openPreferences: panels.openPreferences,
    },
  });

  window.reading.onSyncSettings(target => {
    if (target === 'libraries') void openManager?.();
    else void window.reading.openSyncWindow();
  });
  mountSyncIndicator({
    read: () => window.reading.syncStatus(true),
    openManager: () => void window.reading.openSyncWindow().catch(error => message(String(error))),
  });
  const libraryButton = $<HTMLButtonElement>('library-switcher');
  libraryButton.hidden = k.windowFlags.mode !== 'main';
  const openManager = libraryButton.hidden
    ? undefined
    : mountLibrarySwitcher({
        openBackup: () => panels.openPreferences('backup'),
        button: libraryButton,
        menu: $('context-menu'),
        ask: k.ask,
        save,
        message,
      });

  k.bus.on('card:saved', () => panels.refreshCounts());
  k.bus.on('counts:invalidated', () => panels.refreshCounts());
  k.bus.on('prerequisites:changed', () => panels.refreshPrerequisiteQueues());
  k.bus.on('relations:changed', async event => {
    if (event.refreshAnchors) await refreshAnchors();
    await refreshRelations();
    await panels.refreshCounts();
  });
  k.bus.on('nodes:changed', async event => {
    if (event.refreshAnchors) await refreshAnchors();
    await tree.refresh([...event.ids]);
    if (session.study) {
      await session.refreshSnapshot();
      await session.present();
    }
    await refreshRelations();
    await panels.refreshCounts();
    if (browser.visible) void browser.refresh();
  });

  installScrollbarSizing();

  return {
    statistics,
    trash,
    openCardInfo,
    openStatistics,
    refreshRelations,
    refreshZoneTree,
    panels,
    contextMenuDeps,
    contextMenu,
    browserTrashContext,
    browser,
  };
}
