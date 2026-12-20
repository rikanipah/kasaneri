/** 主工作区卡片控制器：装配编辑器、学习会话、撤销桥与卡片标签/摘录创建器。 */
import type { Anchor, Material, TreeNode } from '../../core/model';
import { createMemoryTree } from '../../features/memory';
import { mountHeadingOutline } from '../editor';
import { createSelectionDragHandler } from '../trees';
import { createEditorMounter } from './app-editor-mount';
import { createCardViewStateStore } from './view-state';
import { createUndoBridge } from './app-undo';
import { createCardCreators } from './card-creation';
import { mountCardTags } from './card-tags';
import type { WorkspaceCore } from './kernel-state';
import { mountRelationController } from './relation-controller';
import type { ShellLayer } from './refresh-controller';
import { StudySession } from './session';
import type { TreesLayer } from './trees-controller';
import { flashCardNotice } from './workspace-chrome';
import { WorkspaceEditor } from './workspace-editor';
import {
  refreshAnchors as refreshAnchorsView,
  renderBreadcrumbs as renderBreadcrumbsView,
  selectSource as selectSourceView,
} from './workspace-view';

export interface CardDownstream {
  treeLayer: () => TreesLayer;
  shellLayer: () => ShellLayer;
}

/** 装配编辑器、会话、撤销桥与卡片创建器，并挂载节点/关系控制器。 */
export function mountCardController(k: WorkspaceCore, downstream: CardDownstream) {
  const { $, request, trashRequest, enqueue, message } = k;
  const save = (): Promise<void> => workspaceEditor.save();
  let relationLayer!: ReturnType<typeof mountRelationController>;
  let relationsPanel!: ReturnType<typeof createMemoryTree>;
  const viewStateStore = createCardViewStateStore({
    read: key => request('settingGet', { key }),
    write: async (key, value) => {
      await request('settingSet', { key, value });
    },
  });

  const workspaceEditor = new WorkspaceEditor($('workspace'), {
    drafts: {
      request,
      onSaved: () => {
        void refreshAnchors();
      },
      onAutosave: () =>
        void enqueue(async () => {
          await save();
          await downstream.shellLayer().panels.refreshCounts();
        }),
      onChange: (draft, section, value, typing, composition, anchors, points) =>
        undo.recordTextChange(draft, section, value, typing, composition, anchors, points),
    },
    view: {
      onLeaveCard: (id, position) => {
        void viewStateStore.record(id, position).catch(() => {});
      },
      onError: message,
      writeSplit: payload => request('settingSet', payload),
    },
    outline: {
      onAddReadingPoint: (section, sourceFrom, sourceTo) =>
        workspaceEditor.editors?.[section]?.addReadingPointAt({ sourceFrom, sourceTo }),
      refresh: () => outline.refresh(),
    },
    navigation: {
      onNavigate: target => void enqueue(() => editorMount.open(target)),
      onNavigateChoice: (ids, at, types) => void downstream.treeLayer().showLinkPicker(ids, at, types),
    },
    selection: {
      onAnchorContext: (event, ids, section) => relationLayer.anchorActions.showAnchorMenu(event, ids, section),
      onSelectionContext: (event, section, from, to) =>
        void relationLayer.anchorActions.showSelectionAnchorMenu(event, section, from, to),
      onSelectionDrag: createSelectionDragHandler({
        onlyRelated: () => k.windowFlags.mode === 'system',
        services: { request, enqueue, save, recordUndo: entry => undo.recordUndo(entry) },
        currentDraft: () => workspaceEditor.current,
        relations: {
          previewDrop: (point, onlyRelated) => relationsPanel.previewTextSelectionDrop(point, onlyRelated),
          dropAt: (x, y, onlyRelated) => relationsPanel.dropTextSelectionAt(x, y, onlyRelated),
        },
        refresh: {
          afterLink: branch => relationLayer.relations.refreshAfterLink(branch),
          anchors: () => refreshAnchors(),
        },
      }),
    },
    attachments: {
      onInsertMenu: (event, attachment, fileLink, addReadingPoint) =>
        downstream.shellLayer().panels.cardMenus.showEditorInsertMenu(event, attachment, fileLink, addReadingPoint),
      onImageContext: (draft, section, event, image) =>
        downstream.shellLayer().panels.cardMenus.showWorkspaceAttachmentMenu(draft, section, event, image),
      onAttachments: files => window.reading.importFiles(files),
    },
  });
  k.setDraftReader(() => workspaceEditor.current);

  const outline = mountHeadingOutline(() => workspaceEditor.editors);
  window.addEventListener('pagehide', () => workspaceEditor.recordLeavePosition());

  const session = new StudySession({
    services: {
      request,
      enqueue,
      save,
      open: (id, source, force, treeScroll) => editorMount.open(id, source, force, treeScroll),
      refreshCounts: () => downstream.shellLayer().panels.refreshCounts(),
      refreshLater: async holdChanged => {
        const shell = downstream.shellLayer();
        if (holdChanged) {
          await downstream.treeLayer().tree.refreshOpenBranches();
          await shell.refreshRelations();
        }
        cardTags.refreshIfOpen();
        if (shell.browser.visible) void shell.browser.refresh();
      },
      message,
      recordUndo: entry => undo.recordUndo(entry),
      canUndo: () => k.undoStack.size() > 0,
    },
    views: {
      browser: () => downstream.shellLayer().browser,
      tree: () => downstream.treeLayer().tree,
      editors: () => workspaceEditor.editors,
      current: () => workspaceEditor.current,
      emptyWorkspace: text => editorMount.emptyWorkspace(text),
    },
    state: {
      settings: () => k.configuration.settings,
      highlights: () => k.highlights,
      opensReviewZone: k.windowFlags.mode === 'main',
      systemZone: k.windowFlags.mode === 'system',
      pinnedReturnCard: () => (k.windowFlags.mode === 'main' ? k.pinnedReturnCardId : null),
      clearPinnedReturnCard: () => {
        k.pinnedReturnCardId = null;
        session.renderControls();
      },
      patchCardFlags: k.patchCardFlags,
      clearCardFlags: k.clearCardFlags,
    },
    readingAndMode: {
      currentReadingPosition: () => editorMount.currentReadingPosition(),
      readingPosition: id => (k.openedReadingPosition?.id === id ? k.openedReadingPosition.position : 0),
      editorMode: () => editorMount.getEditorMode(),
      setEditorMode: mode => editorMount.setEditorMode(mode),
    },
    ui: {
      hideStudyMenu: k.hideStudyMenu,
      applyCardBadge: k.applyCardBadge,
      onPresentationChange: outline.refresh,
      scrollEditorTo: position => editorMount.scrollEditorTo(position),
      shortcutKey: k.shortcutKey,
      shortcutTitle: k.shortcutTitle,
      flashCardNotice,
    },
  });

  const editorMount = createEditorMounter({
    mode: k.windowFlags.mode,
    services: { el: $, request, save, ask: k.ask, message },
    editor: {
      workspaceEditor,
      session,
      outline,
      cancelReselection: () => relationLayer.anchorActions.cancelReselection(),
      navHistory: k.navHistory,
    },
    views: {
      tree: () => downstream.treeLayer().tree,
      browser: () => downstream.shellLayer().browser,
      relationsPanel: () => relationsPanel,
      zoneTriage: () => downstream.treeLayer().zoneTriage,
      cardTags: () => cardTags,
    },
    state: {
      cardFlags: k.cardFlags,
      anchorCache: k.anchorCache,
      getConfiguration: () => k.configuration,
      getHighlights: () => k.highlights,
      setHighlights: next => {
        k.highlights = next;
      },
      setActiveFolderId: id => {
        k.activeFolderId = id;
      },
      setOpenedReadingPosition: pos => {
        k.openedReadingPosition = pos;
      },
      getFontSize: () => k.fontSize,
      setFontSize: size => {
        k.fontSize = size;
      },
    },
    actions: {
      applyCardBadge: k.applyCardBadge,
      renderBreadcrumbs: note => renderBreadcrumbs(note),
      refreshRelations: () => downstream.shellLayer().refreshRelations(),
      selectSource: source => selectSource(source),
      saveName: (node, title) => relationLayer.saveName(node, title),
      hideStudyMenu: k.hideStudyMenu,
    },
  });

  const undo = createUndoBridge({
    services: { enqueue, save, request },
    undoStack: k.undoStack,
    editor: {
      workspaceEditor,
      editorStack: () => $('editor-stack'),
      focusedEditor: editorMount.focusedEditor,
    },
    views: {
      session,
      browser: () => downstream.shellLayer().browser,
      open: editorMount.open,
    },
    refresh: {
      anchors: () => refreshAnchors(),
      counts: () => downstream.shellLayer().panels.refreshCounts(),
    },
  });

  const workspaceViewDeps = {
    services: { request, enqueue, open: editorMount.open },
    tree: {
      reveal: (id: string) => downstream.treeLayer().tree.reveal(id),
      setActiveFolder: (id: string | null) => {
        k.activeFolderId = id;
      },
      pathFor: k.zone
        ? (id: string) => downstream.treeLayer().zoneTree!.request<TreeNode[]>('directoryPath', { id })
        : undefined,
    },
    editor: {
      currentDraft: () => workspaceEditor.current,
      editors: () => workspaceEditor.editors,
      cacheAnchors: (id: string, anchors: Anchor[]) => k.anchorCache.set(id, anchors),
    },
    plain: () => k.windowFlags.mode === 'card',
  };
  const renderBreadcrumbs = (note: Material) => renderBreadcrumbsView(workspaceViewDeps, note);
  const selectSource = (source: Anchor) => selectSourceView(workspaceViewDeps.editor.editors, source);
  const refreshAnchors = () => refreshAnchorsView(workspaceViewDeps);

  const cardTags = mountCardTags({
    request,
    enqueue,
    currentCardId: () => workspaceEditor.current?.note.id ?? null,
    flags: id => k.cardFlags.get(id),
    refreshHold: async () => {
      await downstream.treeLayer().tree.refreshOpenBranches();
      await downstream.shellLayer().panels.refreshStudyView(false);
    },
    recordUndo: entry => undo.recordUndo(entry),
  });

  const cardCreators = createCardCreators({
    services: { request, trashRequest, enqueue, save, open: id => editorMount.open(id), message },
    editor: {
      currentDraft: () => workspaceEditor.current,
      focusQuestionEditor: () => workspaceEditor.editors?.question.view.focus(),
      forgetDraft: id => workspaceEditor.forgetDraft(id),
    },
    tree: {
      selectedTreeNode: () => downstream.treeLayer().tree.selectedNode(),
      refreshTree: (ids, extra) => downstream.treeLayer().tree.refresh(ids, extra ?? undefined),
      revealTree: id => downstream.treeLayer().tree.reveal(id),
    },
    history: {
      recordCreation: (node: TreeNode) => relationLayer.recordCreation(node),
      recordUndo: entry => undo.recordUndo(entry),
    },
    refresh: {
      renderBreadcrumbs,
      refreshAnchors,
      refreshRelations: () => downstream.shellLayer().refreshRelations(),
      refreshCounts: () => downstream.shellLayer().panels.refreshCounts(),
    },
    session,
  });

  relationLayer = mountRelationController(
    k,
    { workspaceEditor, session, editorMount, undo, renderBreadcrumbs, refreshAnchors, cardCreators },
    {
      tree: () => downstream.treeLayer().tree,
      browser: () => downstream.shellLayer().browser,
      panels: () => downstream.shellLayer().panels,
      relationsPanel: () => relationsPanel,
      refreshRelations: () => downstream.shellLayer().refreshRelations(),
      refreshZoneTree: () => downstream.shellLayer().refreshZoneTree(),
    },
  );

  const memoryTreeHost = $<HTMLDetailsElement>('card-relations');
  k.memoryTreeHome = memoryTreeHost.parentElement;
  relationsPanel = createMemoryTree(memoryTreeHost, {
    relate: relationLayer.relations.relateMemoryCards,
    open: id => downstream.shellLayer().panels.cardMenus.openMemoryCard(id),
    context: (item, selected, event) =>
      downstream
        .shellLayer()
        .panels.cardMenus.relationContext(
          item,
          selected,
          event,
          downstream.shellLayer().browser.visible ? downstream.shellLayer().browser.reviewMemoryCardId() : undefined,
          relationsPanel.hasDirectParent(),
        ),
    error: message,
  });

  return {
    workspaceEditor,
    outline,
    session,
    editorMount,
    undo,
    renderBreadcrumbs,
    selectSource,
    refreshAnchors,
    cardTags,
    cardCreators,
    ...relationLayer,
    memoryTreeHost,
    relationsPanel,
  };
}

export type CardEditorLayer = ReturnType<typeof mountCardController>;
