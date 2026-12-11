/** 主工作区装配入口：初始化内核状态并按顺序挂载各控制器与宿主事件。 */
import type { AttachmentDocument } from '../../core/attachment-document';
import { registerFeatures } from '../../features';
import { bindAppChromeAndBoot } from './app-boot';
import { initShellChrome } from './app-panels';
import { bindAppShortcuts } from './app-shortcuts';
import { mountCardController } from './card-controller';
import { createAppKernel } from './kernel-state';
import { localizeMarkup } from './localize-markup';
import { mountRefreshController } from './refresh-controller';
import { mountTreesController } from './trees-controller';
import { bindWindowEvents } from './window-events';

/** 启动渲染进程主工作区应用。 */
export function bootRendererApp(): void {
  localizeMarkup();
  for (const problem of registerFeatures()) console.error('[features]', problem);

  const k = createAppKernel();
  initShellChrome(k.windowFlags.mode, k.$);
  mountCardController(k);
  mountTreesController(k);
  mountRefreshController(k);

  const workspaceEditor = k.slot('workspaceEditor');
  const session = k.slot('session');
  const editorMount = k.slot('editorMount');
  const panels = k.slot('panels');
  const tree = k.slot('tree');
  const browser = k.slot('browser');
  const nodeOps = k.slot('nodeOps');
  const save = () => workspaceEditor.save();
  const { $, request, studyRequest, enqueue, ask, message, windowFlags, zone } = k;

  bindAppShortcuts({
    state: {
      getState: () => ({
        study: session.study,
        editing: session.editing,
        answerShown: session.answerShown,
        currentCardId: workspaceEditor.current?.note.id ?? null,
        hasTaggableCard: !!workspaceEditor.current && workspaceEditor.current.note.kind !== 'folder',
        mode: windowFlags.mode,
        soloWindow: k.soloWindow,
        browserVisible: browser.visible,
      }),
      getConfiguration: () => k.configuration,
      getCurrentDraft: () => workspaceEditor.current,
      getSelectedNode: () => tree.selectedNode(),
      getDirectoryCollapsed: () => k.directoryCollapsed,
      getZone: () => zone,
    },
    ui: {
      directoryPanel: k.slot('directoryPanel'),
      contextMenu: $('context-menu'),
      ignoreKeysOn: () => editorMount.editorModeButton,
      focusedEditor: editorMount.focusedEditor,
      focusedTableCell: editorMount.focusedTableCell,
      commitFocusedTableCell: editorMount.commitFocusedTableCell,
      session,
    },
    services: {
      enqueue,
      undoLatest: k.slot('undo').undoLatest,
      cancelReselection: () => k.slot('anchorActions').cancelReselection(),
      hideStudyMenu: k.hideStudyMenu,
      saveAndRefreshCounts: async () => {
        await save();
        await panels.refreshCounts();
      },
    },
    cards: {
      createExcerpt: (draft, section, kind, from, to, selected, fromEditor) =>
        k
          .slot('cardCreators')
          .createExcerpt(draft, section, kind, from, to, selected as AttachmentDocument | undefined, fromEditor),
      createParentAbove: k.slot('cardCreators').createParentAbove,
      showRelatedMenu: (draft, section, from, to, event) =>
        k.slot('anchorActions').showRelatedMenu(draft, section, from, to, event),
      directChildParent: k.slot('cardCreators').directChildParent,
      newNode: (kind, parentId, content, anchor) =>
        k.slot('newNode')(kind, parentId, content as AttachmentDocument | undefined, anchor),
      createTopicInDefaultFolder: content =>
        k.slot('createTopicInDefaultFolder')(content as AttachmentDocument | undefined),
    },
    navigation: {
      toggleDirectory: panels.toggleDirectory,
      clearTreeSelection: () => tree.clearSelection(),
      clearRelationsSelection: () => k.slot('relationsPanel').clearSelection(),
      navigateBack: k.slot('navigateBack'),
      navigateForward: k.slot('navigateForward'),
      revealInTree: id => tree.reveal(id),
      collapseAll: async () => tree.collapseAll(),
    },
    actions: {
      showSwitcher: () => k.slot('switcher').show(),
      toggleCardTags: () => k.slot('cardTags').toggle(true),
      renameNode: k.slot('renameTreeNode'),
      removeNode: nodeOps.remove,
      toggleHighlightKey: editorMount.toggleHighlightKey,
      openPreferences: panels.openPreferences,
    },
  });

  bindWindowEvents({
    flags: {
      mode: windowFlags.mode,
      zone,
      hasZoneTree: !!k.zoneTree,
      soloBrowser: k.soloBrowser,
      soloCard: k.soloCard,
      soloWindow: k.soloWindow,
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
      zoneTriage: k.zoneTriage,
    },
    state: {
      setActiveReviewDeckId: id => (k.activeReviewDeckId = id),
      setActiveFolderId: id => (k.activeFolderId = id),
      setPinnedReturnCardId: id => (k.pinnedReturnCardId = id),
      setConfiguration: next => (k.configuration = next),
      applyConfiguration: panels.applyConfiguration,
    },
    refresh: {
      renderBreadcrumbs: k.slot('renderBreadcrumbs'),
      refreshCounts: panels.refreshCounts,
      refreshRelations: k.slot('refreshRelations'),
      refreshAnchors: k.slot('refreshAnchors'),
      refreshStudyView: panels.refreshStudyView,
      refreshZoneTree: k.slot('refreshZoneTree'),
      refreshAfterDirectoryRemoval: nodeOps.refreshAfterDirectoryRemoval,
      recordCreation: k.slot('recordCreation'),
    },
  });

  bindAppChromeAndBoot({
    flags: { windowFlags, zone, hasZoneTree: !!k.zoneTree, soloCard: k.soloCard, soloWindow: k.soloWindow },
    services: { el: $, request, studyRequest, enqueue, ask, message },
    views: { workspaceEditor, session, tree, browser },
    state: {
      setConfiguration: next => (k.configuration = next),
      applyConfiguration: panels.applyConfiguration,
      getConfiguration: () => k.configuration,
      applyEditorFontSize: editorMount.applyEditorFontSize,
      getFontSize: () => k.fontSize,
    },
    directory: {
      setDirectoryCollapsed: next => (k.directoryCollapsed = next),
      applyDirectory: panels.applyDirectory,
      getDirectoryTypes: () => k.directoryTypes,
      setDirectoryTypes: next => (k.directoryTypes = next),
      applyDirectoryTypes: panels.applyDirectoryTypes,
      setActiveFolderId: id => (k.activeFolderId = id),
    },
    actions: {
      open: editorMount.open,
      emptyWorkspace: editorMount.emptyWorkspace,
      refreshCounts: panels.refreshCounts,
      undoLatest: k.slot('undo').undoLatest,
      hideStudyMenu: k.hideStudyMenu,
      toggleHighlightKey: editorMount.toggleHighlightKey,
    },
  });
}
