/** 主工作区卡片控制器：装配编辑器、学习会话、撤销桥与卡片标签/摘录创建器。 */
import type { Anchor, Material, TreeNode } from '../../core/model';
import { createMemoryTree } from '../../features/memory';
import { mountHeadingOutline } from '../editor';
import { createSelectionDragHandler } from '../trees';
import { createEditorMounter } from './app-editor-mount';
import { createUndoBridge } from './app-undo';
import { createCardCreators } from './card-creation';
import { mountCardTags } from './card-tags';
import type { AppKernel } from './kernel-state';
import { mountRelationController } from './relation-controller';
import { StudySession } from './session';
import { flashCardNotice } from './workspace-chrome';
import { WorkspaceEditor } from './workspace-editor';
import {
  refreshAnchors as refreshAnchorsView,
  renderBreadcrumbs as renderBreadcrumbsView,
  selectSource as selectSourceView,
} from './workspace-view';

/** 装配编辑器、会话、撤销桥与卡片创建器，并挂载节点/关系控制器。 */
export function mountCardController(k: AppKernel): void {
  const { $, request, directoryMove, trashRequest, enqueue, message } = k;
  const save = (): Promise<void> => k.slot('workspaceEditor').save();

  const workspaceEditor = k.bind(
    'workspaceEditor',
    new WorkspaceEditor($('workspace'), {
      request,
      onSaved: () => void k.slot('refreshAnchors')(),
      onAutosave: () =>
        void enqueue(async () => {
          await save();
          await k.slot('panels').refreshCounts();
        }),
      onChange: (draft, section, value, typing, composition, anchors) =>
        k.slot('undo').recordTextChange(draft, section, value, typing, composition, anchors),
      onStructureChange: () => k.slot('outline').refresh(),
      onNavigate: target => void enqueue(() => k.slot('editorMount').open(target)),
      onNavigateChoice: (ids, at, types) => void k.slot('showLinkPicker')(ids, at, types),
      onInsertMenu: (event, attachment, fileLink) =>
        k.slot('panels').cardMenus.showEditorInsertMenu(event, attachment, fileLink),
      onAnchorContext: (event, ids, section) => k.slot('anchorActions').showAnchorMenu(event, ids, section),
      onSelectionContext: (event, section, from, to) =>
        void k.slot('anchorActions').showSelectionAnchorMenu(event, section, from, to),
      onSelectionDrag: createSelectionDragHandler({
        onlyRelated: () => k.windowFlags.mode === 'system',
        services: { request, enqueue, save, recordUndo: entry => k.slot('undo').recordUndo(entry) },
        currentDraft: () => k.slot('workspaceEditor').current,
        relations: {
          previewDrop: (point, onlyRelated) => k.slot('relationsPanel').previewTextSelectionDrop(point, onlyRelated),
          dropAt: (x, y, onlyRelated) => k.slot('relationsPanel').dropTextSelectionAt(x, y, onlyRelated),
        },
        refresh: {
          afterLink: branch => k.slot('relations').refreshAfterLink(branch),
          anchors: () => k.slot('refreshAnchors')(),
        },
      }),
      onImageContext: (draft, section, event, image) =>
        k.slot('panels').cardMenus.showWorkspaceAttachmentMenu(draft, section, event, image),
      onAttachments: files => window.reading.importFiles(files),
      onError: message,
    }),
  );
  const outline = k.bind(
    'outline',
    mountHeadingOutline(() => workspaceEditor.editors),
  );

  const session = k.bind(
    'session',
    new StudySession({
      services: {
        request,
        enqueue,
        save,
        open: (id, source, force, treeScroll) => k.slot('editorMount').open(id, source, force, treeScroll),
        refreshCounts: () => k.slot('panels').refreshCounts(),
        message,
        recordUndo: entry => k.slot('undo').recordUndo(entry),
        canUndo: () => k.undoStack.size() > 0,
      },
      views: {
        browser: () => k.slot('browser'),
        tree: () => k.slot('tree'),
        editors: () => workspaceEditor.editors,
        current: () => workspaceEditor.current,
        emptyWorkspace: text => k.slot('editorMount').emptyWorkspace(text),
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
        currentReadingPosition: () => k.slot('editorMount').currentReadingPosition(),
        readingPosition: id => (k.openedReadingPosition?.id === id ? k.openedReadingPosition.position : 0),
        editorMode: () => k.slot('editorMount').getEditorMode(),
        setEditorMode: mode => k.slot('editorMount').setEditorMode(mode),
      },
      ui: {
        hideStudyMenu: k.hideStudyMenu,
        applyCardBadge: k.applyCardBadge,
        onPresentationChange: outline.refresh,
        scrollEditorTo: position => k.slot('editorMount').scrollEditorTo(position),
        shortcutKey: k.shortcutKey,
        shortcutTitle: k.shortcutTitle,
        flashCardNotice,
      },
    }),
  );

  const editorMount = k.bind(
    'editorMount',
    createEditorMounter({
      mode: k.windowFlags.mode,
      services: { el: $, request, save, ask: k.ask, message },
      editor: {
        workspaceEditor,
        session,
        outline,
        cancelReselection: () => k.slot('anchorActions').cancelReselection(),
        navHistory: k.navHistory,
      },
      views: {
        tree: () => k.slot('tree'),
        browser: () => k.slot('browser'),
        relationsPanel: () => k.slot('relationsPanel'),
        zoneTriage: () => k.zoneTriage,
        cardTags: () => k.slot('cardTags'),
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
        renderBreadcrumbs: note => k.slot('renderBreadcrumbs')(note),
        refreshRelations: () => k.slot('refreshRelations')(),
        selectSource: source => k.slot('selectSource')(source),
        saveName: (node, title) => k.slot('saveName')(node, title),
        hideStudyMenu: k.hideStudyMenu,
      },
    }),
  );

  const undo = k.bind(
    'undo',
    createUndoBridge({
      services: { enqueue, save, request },
      undoStack: k.undoStack,
      editor: {
        workspaceEditor,
        editorStack: () => $('editor-stack'),
        focusedEditor: editorMount.focusedEditor,
      },
      views: {
        session,
        browser: () => k.slot('browser'),
        open: editorMount.open,
      },
      refresh: {
        anchors: () => k.slot('refreshAnchors')(),
        counts: () => k.slot('panels').refreshCounts(),
      },
    }),
  );

  const workspaceViewDeps = k.bind('workspaceViewDeps', {
    services: { request, enqueue, open: editorMount.open },
    tree: {
      reveal: id => k.slot('tree').reveal(id),
      setActiveFolder: id => {
        if (k.zone === 'review') k.activeReviewDeckId = id ?? undefined;
        else if (!k.zone) k.activeFolderId = id;
      },
      pathFor:
        k.windowFlags.mode === 'review' || k.windowFlags.mode === 'system'
          ? id => request<TreeNode[]>('zonePath', { zone: k.windowFlags.mode as 'review' | 'system', id })
          : undefined,
    },
    editor: {
      currentDraft: () => workspaceEditor.current,
      editors: () => workspaceEditor.editors,
      cacheAnchors: (id, anchors) => {
        k.anchorCache.set(id, anchors);
      },
    },
    plain: () => k.windowFlags.mode === 'card',
  });
  const renderBreadcrumbs = k.bind('renderBreadcrumbs', (note: Material) =>
    renderBreadcrumbsView(workspaceViewDeps, note),
  );
  k.bind('selectSource', (source: Anchor) => selectSourceView(workspaceViewDeps.editor.editors, source));
  const refreshAnchors = k.bind('refreshAnchors', () => refreshAnchorsView(workspaceViewDeps));

  k.bind(
    'cardTags',
    mountCardTags({
      request,
      enqueue,
      recordUndo: undo.recordUndo,
      currentCardId: () => {
        const note = workspaceEditor.current?.note;
        return note && note.kind !== 'folder' ? note.id : null;
      },
      flags: id => k.cardFlags.get(id),
    }),
  );

  k.bind(
    'cardCreators',
    createCardCreators({
      services: { request, directoryMove, trashRequest, enqueue, save, open: id => editorMount.open(id), message },
      editor: {
        currentDraft: () => k.slot('workspaceEditor').current,
        focusQuestionEditor: () => workspaceEditor.editors?.question.view.focus(),
        forgetDraft: id => workspaceEditor.forgetDraft(id),
      },
      tree: {
        selectedTreeNode: () => k.slot('tree').selectedNode(),
        refreshTree: (ids, extra) => k.slot('tree').refresh(ids, extra ?? undefined),
        revealTree: id => k.slot('tree').reveal(id),
      },
      history: {
        recordCreation: node => k.slot('recordCreation')(node),
        recordUndo: entry => undo.recordUndo(entry),
      },
      refresh: {
        renderBreadcrumbs,
        refreshAnchors,
        refreshRelations: () => k.slot('refreshRelations')(),
        refreshCounts: () => k.slot('panels').refreshCounts(),
      },
    }),
  );

  mountRelationController(k);

  const memoryTreeHost = k.bind('memoryTreeHost', $<HTMLDetailsElement>('card-relations'));
  k.memoryTreeHome = memoryTreeHost.parentElement;
  const relations = k.slot('relations');
  const relationsPanel = k.bind(
    'relationsPanel',
    createMemoryTree(memoryTreeHost, {
      relate: relations.relateMemoryCards,
      open: id => k.slot('panels').cardMenus.openMemoryCard(id),
      context: (item, selected, event) =>
        k
          .slot('panels')
          .cardMenus.relationContext(
            item,
            selected,
            event,
            k.slot('browser').visible ? k.slot('browser').reviewMemoryCardId() : undefined,
            relationsPanel.hasDirectParent(),
          ),
      error: message,
    }),
  );
}
