/** 主工作区刷新与面板控制器：装配统计、垃圾桶、右键菜单、配置面板与卡片浏览器。 */
import { t } from '../../core/i18n';
import type { NodeKind, TreeNode } from '../../core/model';
import { showBrowserTrashContext, showContextMenu } from '../primitives';
import { mountLibrarySwitcher, mountSyncIndicator, TrashDialog } from '../preferences';
import { StatisticsDialog } from '../statistics';
import { mountZoneShell } from '../trees';
import { createAppBrowser } from './app-browser';
import { createAppPanels } from './app-panels';
import type { AppKernel } from './kernel-state';
import { installScrollbarSizing } from './scrollbar-sizing';

/** 装配统计/回收站弹窗、上下文菜单、配置面板与卡片浏览器。 */
export function mountRefreshController(k: AppKernel): void {
  const { $, request, studyRequest, trashRequest, enqueue, message } = k;
  const workspaceEditor = k.slot('workspaceEditor');
  const session = k.slot('session');
  const editorMount = k.slot('editorMount');
  const undo = k.slot('undo');
  const outline = k.slot('outline');
  const relationsPanel = k.slot('relationsPanel');
  const cardTags = k.slot('cardTags');
  const relations = k.slot('relations');
  const tree = k.slot('tree');
  const nodeOps = k.slot('nodeOps');
  const movePickerDeps = k.slot('movePickerDeps');
  const refreshAnchors = k.slot('refreshAnchors');
  const renderBreadcrumbs = k.slot('renderBreadcrumbs');
  const save = () => workspaceEditor.save();

  const statistics = k.bind(
    'statistics',
    new StatisticsDialog(request, change => {
      undo.recordUndo({
        run: async applied => {
          await save();
          await studyRequest('setPrerequisite', { ...change, mode: change.expected, expected: change.mode });
          applied();
          await k.slot('panels').refreshPrerequisiteQueues();
        },
      });
      void enqueue(() => k.slot('panels').refreshPrerequisiteQueues());
    }),
  );

  const trash = k.bind(
    'trash',
    new TrashDialog(
      trashRequest,
      request,
      (id, parentId) =>
        void enqueue(async () => {
          await refreshAnchors();
          await tree.refresh([null, parentId, id]);
          if (session.study) {
            await session.refreshSnapshot();
            await session.present();
          }
          await k.slot('refreshRelations')();
          await k.slot('panels').refreshCounts();
          const browser = k.slot('browser');
          if (browser.visible) void browser.refresh();
        }),
    ),
  );

  const openCardInfo = k.bind('openCardInfo', async (id: string) => {
    try {
      await enqueue(save);
      await statistics.openCard(id);
    } catch (error) {
      message((error as Error).message);
    }
  });

  const openStatistics = k.bind('openStatistics', async (folderId?: string) => {
    try {
      await enqueue(save);
      await window.reading.openStatisticsWindow(folderId ?? null, k.windowFlags.mode === 'main' ? 'reading' : 'review');
    } catch (error) {
      message((error as Error).message);
    }
  });

  const refreshRelations = k.bind('refreshRelations', () => {
    const browser = k.slot('browser');
    const id = browser.visible
      ? browser.reviewMemoryCardId()
      : !k.soloCard && workspaceEditor.current !== null && workspaceEditor.current.note.kind !== 'folder'
        ? workspaceEditor.current.note.id
        : null;
    return relationsPanel.show(id);
  });

  const refreshZoneTree = k.bind('refreshZoneTree', async () => {
    await tree.refreshOpenBranches();
    if (k.activeReviewDeckId && k.zoneTree) {
      const path = await k.zoneTree.request<TreeNode[]>('directoryPath', { id: k.activeReviewDeckId });
      if (!path.length) k.activeReviewDeckId = undefined;
    }
    await k.zoneTriage?.refreshContainers();
    const current = workspaceEditor.current;
    if (current) await renderBreadcrumbs(current.note);
  });

  const panels = k.bind(
    'panels',
    createAppPanels({
      flags: {
        zone: k.zone,
        soloBrowser: k.soloBrowser,
        soloCard: k.soloCard,
        soloWindow: k.soloWindow,
        hasZoneTree: !!k.zoneTree,
        zoneCounts: k.zoneTree?.counts,
      },
      services: { el: $, request, studyRequest, enqueue, save, message, recordUndo: undo.recordUndo },
      views: {
        workspaceEditor,
        session,
        tree,
        browser: () => k.slot('browser'),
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
    }),
  );

  const contextMenuDeps = k.bind('contextMenuDeps', {
    services: { ask: k.ask, request, studyRequest, enqueue, save, message, recordUndo: undo.recordUndo },
    views: {
      currentCardId: () => workspaceEditor.current?.note.id ?? null,
      session,
      tree: { selectedForMove: node => tree.selectedForMove(node) },
      focusInTree: k.soloCard
        ? null
        : {
            label:
              k.windowFlags.mode === 'review'
                ? t('在复习树中聚焦')
                : k.windowFlags.mode === 'system'
                  ? t('在体系树中聚焦')
                  : t('在待办树中聚焦'),
            run: async id => {
              await tree.reveal(id);
              await editorMount.open(id);
            },
          },
      treeRefresh: parentId => tree.refresh([parentId]),
      browser: {
        get visible() {
          return k.slot('browser').visible;
        },
        refresh: () => k.slot('browser').refresh(),
        hasConflict: id => k.slot('browser').hasConflict(id),
        openConflict: id => k.slot('browser').openConflict(id),
      },
    },
    nodes: {
      showSelectionMenu: k.slot('showSelectionMenu'),
      showMovePicker: k.slot('showMovePicker'),
      setActiveFolder: id => {
        k.activeFolderId = id;
      },
      newNode: (kind, parentId, content, anchor, options) =>
        k.slot('newNode')(kind, parentId, content, anchor, options),
      rename: node => editorMount.rename(node),
      remove: nodeOps.remove,
      open: editorMount.open,
    },
    actions: {
      openStatistics,
      openDeckSettings: folderId => panels.openDeckSettings(folderId),
      openCardInfo,
      prerequisiteItems: id => panels.cardMenus.prerequisiteItems(id),
      createRelated: (id, relation) => panels.cardMenus.createRelated(id, relation),
      convertToRelated: id => panels.cardMenus.convertToRelated(id),
      launchCurrent: nodeOps.launchCurrent,
      setLaunch: nodeOps.setLaunch,
      loadLaunch: nodeOps.loadLaunch,
      openTerminal: cwd => k.terminal.open(cwd),
    },
    refresh: {
      counts: () => panels.refreshCounts(),
      anchors: refreshAnchors,
      relations: refreshRelations,
      patchCardFlags: k.patchCardFlags,
      applyCardBadge: k.applyCardBadge,
    },
  });

  k.bind(
    'contextMenu',
    (node: TreeNode | null, event: MouseEvent, inBrowser = false, extra: Array<[string, () => void]> = []) =>
      showContextMenu(contextMenuDeps, node, event, inBrowser, extra),
  );

  const browserTrashContext = k.bind(
    'browserTrashContext',
    (row: { id: string; kind: NodeKind; deletedAt: string | null }, event: MouseEvent) =>
      showBrowserTrashContext(contextMenuDeps, row, event),
  );

  k.bind(
    'browser',
    createAppBrowser({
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
        memoryTreeHost: k.slot('memoryTreeHost'),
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
    }),
  );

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
      toggleDirectory: panels.toggleDirectory,
      toggleReviewSession: async () => {
        if (!session.study) k.zoneTriage?.stop();
        await session.toggle('cards', k.activeReviewDeckId);
      },
      toggleReadingSession: () => session.toggle('reading', k.activeFolderId || undefined),
      openStatistics,
      openTrash: () => trash.open(),
      openPreferences: panels.openPreferences,
    },
  });

  mountSyncIndicator({
    read: () => window.reading.syncStatus(true),
    openSettings: () => void panels.openPreferences('sync'),
    notify: message,
  });
  mountLibrarySwitcher({
    button: $<HTMLButtonElement>('library-switcher'),
    menu: $('context-menu'),
    ask: k.ask,
    save,
    message,
    enabled: k.windowFlags.mode === 'main',
  });
  installScrollbarSizing();
}
