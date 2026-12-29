/** 主工作区装配入口：初始化编译期核并按严格拓扑顺序挂载各控制器与宿主事件。 */
import type { AttachmentDocument } from '../../core/attachment-document';
import { registerFeatures } from '../../features';
import { canGradeTreeReading } from '../primitives';
import { bindAppChromeAndBoot } from './app-boot';
import { initShellChrome } from './app-panels';
import { bindAppShortcuts } from './app-shortcuts';
import { mountCardController } from './card-controller';
import { readWindowFlags } from './card-window';
import { createWorkspaceCore } from './kernel-state';
import { localizeMarkup } from './localize-markup';
import { mountRefreshController, type ShellLayer } from './refresh-controller';
import { bootSoloStatsWindow } from './solo-stats-boot';
import { mountTreesController, type TreesLayer } from './trees-controller';
import { bindWindowEvents } from './window-events';

/** 启动渲染进程主工作区应用。 */
export function bootRendererApp(): void {
  const initialFlags = readWindowFlags(location.search);
  if (initialFlags.mode === 'stats') {
    bootSoloStatsWindow(initialFlags);
    return;
  }
  localizeMarkup();
  for (const problem of registerFeatures()) console.error('[features]', problem);

  const core = createWorkspaceCore();
  initShellChrome(core.windowFlags.mode, core.$);

  let treeLayer!: TreesLayer;
  let shellLayer!: ShellLayer;
  const cardLayer = mountCardController(core, {
    treeLayer: () => treeLayer,
    shellLayer: () => shellLayer,
  });
  treeLayer = mountTreesController(core, cardLayer, () => shellLayer);
  shellLayer = mountRefreshController(core, cardLayer, treeLayer);

  const { workspaceEditor, session, editorMount, nodeOps } = cardLayer;
  const { tree, zoneTree, zoneTriage } = treeLayer;
  const { panels, browser } = shellLayer;
  const save = () => workspaceEditor.save();
  const { $, request, studyRequest, enqueue, ask, message, windowFlags, zone } = core;

  bindAppShortcuts({
    state: {
      getState: () => ({
        study: session.study,
        editing: session.editing,
        answerShown: session.answerShown,
        currentCardId: workspaceEditor.current?.note.id ?? null,
        treeReading:
          workspaceEditor.current &&
          workspaceEditor.current.note.kind !== 'folder' &&
          tree.selectedNode()?.id === workspaceEditor.current.note.id &&
          canGradeTreeReading(core.cardFlags.get(workspaceEditor.current.note.id))
            ? workspaceEditor.current.note.kind
            : undefined,
        hasTaggableCard: !!workspaceEditor.current && workspaceEditor.current.note.kind !== 'folder',
        mode: windowFlags.mode,
        soloWindow: core.soloWindow,
        browserVisible: browser.visible,
      }),
      getConfiguration: () => core.configuration,
      getCurrentDraft: () => workspaceEditor.current,
      getSelectedNode: () => tree.selectedNode(),
      getDirectoryCollapsed: () => core.directoryCollapsed,
      getZone: () => zone,
    },
    ui: {
      directoryPanel: treeLayer.directoryPanel,
      contextMenu: $('context-menu'),
      ignoreKeysOn: () => editorMount.editorModeButton,
      focusedEditor: editorMount.focusedEditor,
      focusedTableCell: editorMount.focusedTableCell,
      commitFocusedTableCell: editorMount.commitFocusedTableCell,
      session,
    },
    services: {
      enqueue,
      undoLatest: cardLayer.undo.undoLatest,
      redoLatest: cardLayer.undo.redoLatest,
      cancelReselection: () => cardLayer.anchorActions.cancelReselection(),
      hideStudyMenu: core.hideStudyMenu,
      saveAndRefreshCounts: async () => {
        await save();
        await panels.refreshCounts();
      },
    },
    cards: {
      createExcerpt: (draft, section, kind, from, to, selected, fromEditor) =>
        cardLayer.cardCreators.createExcerpt(
          draft,
          section,
          kind,
          from,
          to,
          selected as AttachmentDocument | undefined,
          fromEditor,
        ),
      createParentAbove: cardLayer.cardCreators.createParentAbove,
      showRelatedMenu: (draft, section, from, to, event) =>
        cardLayer.anchorActions.showRelatedMenu(draft, section, from, to, event),
      directChildParent: cardLayer.cardCreators.directChildParent,
      newNode: (kind, parentId, content, anchor) =>
        cardLayer.newNode(kind, parentId, content as AttachmentDocument | undefined, anchor),
      createTopicInDefaultFolder: content =>
        cardLayer.createTopicInDefaultFolder(content as AttachmentDocument | undefined),
    },
    navigation: {
      toggleDirectory: panels.toggleDirectory,
      clearTreeSelection: () => tree.clearSelection(),
      clearRelationsSelection: () => cardLayer.relationsPanel.clearSelection(),
      navigateBack: treeLayer.navigateBack,
      navigateForward: treeLayer.navigateForward,
      revealInTree: id => tree.reveal(id),
      collapseAll: async () => tree.collapseAll(),
    },
    actions: {
      showSwitcher: () => treeLayer.switcher.show(),
      toggleCardTags: () => cardLayer.cardTags.toggle(true),
      renameNode: treeLayer.renameTreeNode,
      removeNode: nodeOps.remove,
      toggleHighlightKey: editorMount.toggleHighlightKey,
      openPreferences: panels.openPreferences,
    },
  });

  bindWindowEvents({
    flags: {
      mode: windowFlags.mode,
      zone,
      hasZoneTree: !!zoneTree,
      soloBrowser: core.soloBrowser,
      soloCard: core.soloCard,
      soloWindow: core.soloWindow,
    },
    services: {
      request,
      studyRequest,
      enqueue,
      open: editorMount.open,
      save,
      emptyWorkspace: editorMount.emptyWorkspace,
      commitFocusedTableCell: editorMount.commitFocusedTableCell,
    },
    views: {
      workspaceEditor,
      session,
      tree,
      browser,
      zoneTriage,
    },
    state: {
      setActiveReviewDeckId: id => (core.activeReviewDeckId = id),
      setActiveFolderId: id => (core.activeFolderId = id),
      setPinnedReturnCardId: id => (core.pinnedReturnCardId = id),
      setConfiguration: next => (core.configuration = next),
      applyConfiguration: panels.applyConfiguration,
    },
    refresh: {
      renderBreadcrumbs: cardLayer.renderBreadcrumbs,
      refreshCounts: panels.refreshCounts,
      refreshRelations: shellLayer.refreshRelations,
      refreshAnchors: cardLayer.refreshAnchors,
      refreshStudyView: panels.refreshStudyView,
      refreshZoneTree: shellLayer.refreshZoneTree,
      refreshAfterDirectoryRemoval: nodeOps.refreshAfterDirectoryRemoval,
      recordCreation: cardLayer.recordCreation,
    },
  });

  bindAppChromeAndBoot({
    flags: { windowFlags, zone, hasZoneTree: !!zoneTree, soloCard: core.soloCard, soloWindow: core.soloWindow },
    services: { el: $, request, studyRequest, enqueue, ask, message },
    views: { workspaceEditor, session, tree, browser },
    state: {
      setConfiguration: next => (core.configuration = next),
      applyConfiguration: panels.applyConfiguration,
      getConfiguration: () => core.configuration,
      applyEditorFontSize: editorMount.applyEditorFontSize,
      getFontSize: () => core.fontSize,
    },
    directory: {
      setDirectoryCollapsed: next => (core.directoryCollapsed = next),
      applyDirectory: panels.applyDirectory,
      getDirectoryTypes: () => core.directoryTypes,
      setDirectoryTypes: next => (core.directoryTypes = next),
      applyDirectoryTypes: panels.applyDirectoryTypes,
      setActiveFolderId: id => (core.activeFolderId = id),
    },
    actions: {
      open: editorMount.open,
      emptyWorkspace: editorMount.emptyWorkspace,
      refreshCounts: panels.refreshCounts,
      undoLatest: cardLayer.undo.undoLatest,
      hideStudyMenu: core.hideStudyMenu,
      toggleHighlightKey: editorMount.toggleHighlightKey,
    },
  });
}
