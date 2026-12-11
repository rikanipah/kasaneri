/** 装配主工作区、待办树、记忆树、编辑器与窗口导航。 */
import { mountHeadingOutline } from './editor-headings';
import { localizeMarkup } from './localize-markup';
import { t } from '../core/i18n';
import type { AttachmentDocument } from '../core/attachment-document';
import { DirectoryTree } from './tree';
import { installScrollbarSizing } from './scrollbar-sizing';
import type { TreeType } from './tree-controls';
import { mountCardTags } from './card-tags';
import { mountSwitcher } from './switcher';
import type { StudyRequest } from '../study/contracts';
import type { TrashRequest, RelationRequest } from '../data/contracts';
import type { DirectoryMoveRequest } from '../data/directory-moves';
import { createMemoryTree } from '../features/memory';
import { createZoneTreeAdapter, mountZoneTriage } from '../features/zone-tree';
import { StatisticsDialog } from './statistics';
import { mountZoneShell } from './zone-shell';
import { TrashDialog } from './trash';
import { TerminalDialog } from './terminal';
import type { Configuration } from './preferences';
import { DEFAULT_SETTINGS, DEFAULT_SHORTCUTS, type CommandId } from '../core/settings';
import { WorkspaceEditor } from './workspace-editor';
import { StudySession, type CardFlags } from './session';
import { createNavigationHistory } from './navigation';
import { readWindowFlags } from './card-window';
import { createAnchorActions } from './anchor-actions';
import { mountSyncIndicator } from './sync-indicator';
import { mountLibrarySwitcher } from './library-switcher';
import { createAskDialog } from './ask-dialog';
import { createLinkPicker } from './link-picker';
import { bindAppShortcuts } from './app-shortcuts';
import { bindWindowEvents } from './window-events';
import { positionMenu, showContextMenu, showBrowserTrashContext, type ContextMenuDeps } from './context-menu';
import { chooseMoveFolder, openMovePicker, openSelectionMenu, type MovePickerDeps } from './move-picker';
import {
  renderBreadcrumbs as renderBreadcrumbsView,
  selectSource as selectSourceView,
  refreshAnchors as refreshAnchorsView,
  type WorkspaceViewDeps,
} from './workspace-view';
import { createSelectionDragHandler } from './selection-drag';
import { flashCardNotice, renderCardStateBadge } from './workspace-chrome';
import {
  newNode as newNodeAction,
  createTopicInDefaultFolder as createTopicInDefaultFolderAction,
  saveName as saveNameAction,
  recordCreation as recordCreationAction,
  type NodeActionsDeps,
} from './node-actions';
import { createCardCreators } from './card-creation';
import { createNodeOperations } from './node-operations';
import { createUndoStack } from './undo-stack';
import { createUndoBridge } from './app-undo';
import { createRelationsBridge } from './app-relations';
import { createAppBrowser } from './app-browser';
import { bindAppChromeAndBoot } from './app-boot';
import { createEditorMounter } from './app-editor-mount';
import { bindDirectoryControls, createAppPanels, initShellChrome } from './app-panels';
import type {
  ActionName,
  Anchor,
  BridgeRequest,
  HighlightVisibility,
  Material,
  NodeKind,
  TreeNode,
} from '../core/model';
import { registerFeatures } from '../features';

localizeMarkup();

for (const problem of registerFeatures()) console.error('[features]', problem);
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const request: BridgeRequest = (action: ActionName, payload?: unknown) => window.reading.request(action, payload);
const studyRequest: StudyRequest = request;
const trashRequest: TrashRequest = request;
const directoryMove: DirectoryMoveRequest = request;
const relationRequest: RelationRequest = request;

const statistics = new StatisticsDialog(request, change => {
  recordUndo({
    run: async applied => {
      await save();
      await studyRequest('setPrerequisite', { ...change, mode: change.expected, expected: change.mode });
      applied();
      await refreshPrerequisiteQueues();
    },
  });
  void enqueue(() => refreshPrerequisiteQueues());
});
const trash = new TrashDialog(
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
      await refreshRelations();
      await refreshCounts();
      if (browser.visible) void browser.refresh();
    }),
);
function shortcutKey(id: CommandId): string {
  try {
    return configuration?.shortcuts?.[id] || '';
  } catch {
    return '';
  }
}
function shortcutTitle(label: string, id: CommandId): string {
  const key = shortcutKey(id),
    text = t(label);
  return key ? t('{0}（快捷键 {1}）', text, key) : text;
}

function applyCardBadge(): void {
  const id = workspaceEditor.current?.note.id;
  renderCardStateBadge(workspaceEditor.current, id ? cardFlags.get(id) : undefined);
}
const cardFlags = new Map<string, CardFlags>();
const patchCardFlags = (id: string, patch: CardFlags) => cardFlags.set(id, { ...(cardFlags.get(id) || {}), ...patch });
const clearCardFlags = (id: string) => {
  cardFlags.delete(id);
};
const anchorCache = new Map<string, Anchor[]>();
const terminal = new TerminalDialog();
async function openCardInfo(id: string) {
  try {
    await enqueue(save);
    await statistics.openCard(id);
  } catch (error) {
    message((error as Error).message);
  }
}
async function openStatistics(folderId?: string) {
  try {
    await enqueue(save);
    await window.reading.openStatisticsWindow(folderId ?? null, windowFlags.mode === 'main' ? 'reading' : 'review');
  } catch (error) {
    message((error as Error).message);
  }
}
const workspaceEditor = new WorkspaceEditor($('workspace'), {
  request,
  onSaved: () => {
    void refreshAnchors();
  },
  onAutosave: () => {
    void enqueue(async () => {
      await save();
      await refreshCounts();
    });
  },
  onChange: (draft, section, value, typing, composition, anchors) =>
    recordTextChange(draft, section, value, typing, composition, anchors),
  onStructureChange: () => outline.refresh(),
  onNavigate: target => {
    void enqueue(() => open(target));
  },
  onNavigateChoice: (ids, at, types) => {
    void showLinkPicker(ids, at, types);
  },
  onInsertMenu: (event, attachment, fileLink) => cardMenus.showEditorInsertMenu(event, attachment, fileLink),
  onAnchorContext: (event, ids, section) => anchorActions.showAnchorMenu(event, ids, section),
  onSelectionContext: (event, section, from, to) =>
    void anchorActions.showSelectionAnchorMenu(event, section, from, to),
  onSelectionDrag: createSelectionDragHandler({
    onlyRelated: () => windowFlags.mode === 'system',
    request,
    enqueue,
    save: () => save(),
    currentDraft: () => workspaceEditor.current,
    previewDrop: (point, onlyRelated) => relationsPanel.previewTextSelectionDrop(point, onlyRelated),
    dropAt: (x, y, onlyRelated) => relationsPanel.dropTextSelectionAt(x, y, onlyRelated),
    recordUndo: entry => recordUndo(entry),
    refreshAfterLink: branch => refreshAfterLink(branch),
    refreshAnchors: () => refreshAnchors(),
  }),
  onImageContext: (draft, section, event, image) => cardMenus.showWorkspaceAttachmentMenu(draft, section, event, image),
  onAttachments: files => window.reading.importFiles(files),
  onError: message,
});
const outline = mountHeadingOutline(() => workspaceEditor.editors);
const save = workspaceEditor.save;
let queue = Promise.resolve();
let fontSize = 16;
let configuration: Configuration = {
  settings: { ...DEFAULT_SETTINGS },
  shortcuts: { ...DEFAULT_SHORTCUTS },
  algorithm: '',
};
let activeFolderId: string | null = null;
let directoryCollapsed = false;
const windowFlags = readWindowFlags(location.search);
const soloCard = windowFlags.cardId;
const soloBrowser = windowFlags.mode === 'browser';
const soloWindow = windowFlags.isSolo;
let pinnedReturnCardId: string | null = null;
let activeReviewDeckId: string | undefined;
let directoryTypes: TreeType[] = ['topic', 'material', 'cloze'];
let highlights: HighlightVisibility = { extract: true, cloze: true, topic: true, related: true, prerequisite: true };
let openedReadingPosition: { id: string; position: number } | null = null;
function hideStudyMenu() {
  $('study-more-menu').hidden = true;
  $('study-more').setAttribute('aria-expanded', 'false');
}

const session = new StudySession({
  request,
  enqueue,
  save,
  open: (id, source, force, treeScroll) => open(id, source, force, treeScroll),
  refreshCounts: () => refreshCounts(),
  emptyWorkspace: text => emptyWorkspace(text),
  message,
  hideStudyMenu,
  applyCardBadge,
  scrollEditorTo: position => scrollEditorTo(position),
  onPresentationChange: outline.refresh,
  recordUndo: entry => recordUndo(entry),
  canUndo: () => undoStack.size() > 0,
  shortcutKey,
  shortcutTitle,
  settings: () => configuration.settings,
  current: () => workspaceEditor.current,
  opensReviewZone: windowFlags.mode === 'main',
  systemZone: windowFlags.mode === 'system',
  pinnedReturnCard: () => (windowFlags.mode === 'main' ? pinnedReturnCardId : null),
  clearPinnedReturnCard: () => {
    pinnedReturnCardId = null;
    session.renderControls();
  },
  editors: () => workspaceEditor.editors,
  highlights: () => highlights,
  browser: () => browser,
  tree: () => tree,
  patchCardFlags,
  clearCardFlags,
  flashCardNotice,
  currentReadingPosition: () => currentReadingPosition(),
  readingPosition: id => (openedReadingPosition?.id === id ? openedReadingPosition.position : 0),
  editorMode: () => editorMount.getEditorMode(),
  setEditorMode: mode => editorMount.setEditorMode(mode),
});

initShellChrome(windowFlags.mode, $);
let noticeTimer: ReturnType<typeof setTimeout> | undefined;
function message(text: string): void {
  $('notice').textContent = text;
  $('notice').hidden = !text;
  if (noticeTimer) clearTimeout(noticeTimer);
  if (text)
    noticeTimer = setTimeout(() => {
      $('notice').hidden = true;
      $('notice').textContent = '';
    }, 3500);
}
window.reading.onStorageError(message);
function enqueue(action: () => Promise<void>): Promise<void> {
  queue = queue.then(action).catch(error => message(error.message || String(error)));
  return queue;
}
const undoStack = createUndoStack();
const navHistory = createNavigationHistory(200);
const ask = createAskDialog($);

const editorMount = createEditorMounter({
  mode: windowFlags.mode,
  el: $,
  request,
  save,
  ask,
  message,
  workspaceEditor,
  session,
  outline,
  cancelReselection: () => anchorActions.cancelReselection(),
  navHistory,
  tree: () => tree,
  browser: () => browser,
  relationsPanel: () => relationsPanel,
  zoneTriage: () => zoneTriage,
  cardTags: () => cardTags,
  cardFlags,
  anchorCache,
  getConfiguration: () => configuration,
  getHighlights: () => highlights,
  setHighlights: next => {
    highlights = next;
  },
  setActiveFolderId: id => {
    activeFolderId = id;
  },
  setOpenedReadingPosition: pos => {
    openedReadingPosition = pos;
  },
  getFontSize: () => fontSize,
  setFontSize: size => {
    fontSize = size;
  },
  applyCardBadge,
  renderBreadcrumbs: note => renderBreadcrumbs(note),
  refreshRelations: () => refreshRelations(),
  selectSource: source => selectSource(source),
  saveName: (node, title) => saveName(node, title),
  hideStudyMenu,
});
const {
  editorModeButton,
  focusedTableCell,
  commitFocusedTableCell,
  setReturnCard,
  open,
  toggleHighlightKey,
  focusedEditor,
  currentReadingPosition,
  scrollEditorTo,
  rename,
  emptyWorkspace,
  applyEditorFontSize,
} = editorMount;

const { recordUndo, undoLatest, recordTextChange } = createUndoBridge({
  undoStack,
  enqueue,
  save,
  request,
  workspaceEditor,
  editorStack: () => $('editor-stack'),
  focusedEditor,
  session,
  browser: () => browser,
  open,
  refreshAnchors: () => refreshAnchors(),
  refreshCounts: () => refreshCounts(),
});

const workspaceViewDeps: WorkspaceViewDeps = {
  request,
  enqueue,
  open,
  tree: { reveal: id => tree.reveal(id) },
  setActiveFolder: id => {
    if (zone === 'review') activeReviewDeckId = id ?? undefined;
    else if (!zone) activeFolderId = id;
  },
  currentDraft: () => workspaceEditor.current,
  editors: () => workspaceEditor.editors,
  cacheAnchors: (id, anchors) => {
    anchorCache.set(id, anchors);
  },
  plain: () => windowFlags.mode === 'card',
  pathFor:
    windowFlags.mode === 'review' || windowFlags.mode === 'system'
      ? id => request<TreeNode[]>('zonePath', { zone: windowFlags.mode as 'review' | 'system', id })
      : undefined,
};
const renderBreadcrumbs = (note: Material) => renderBreadcrumbsView(workspaceViewDeps, note);
const selectSource = (source: Anchor) => selectSourceView(workspaceViewDeps.editors, source);
const refreshAnchors = () => refreshAnchorsView(workspaceViewDeps);
const cardTags = mountCardTags({
  request,
  enqueue,
  recordUndo,
  currentCardId: () => {
    const note = workspaceEditor.current?.note;
    return note && note.kind !== 'folder' ? note.id : null;
  },
  flags: id => cardFlags.get(id),
});

const { createExcerpt, createParentAbove, directChildParent } = createCardCreators({
  request,
  directoryMove,
  trashRequest,
  enqueue,
  save,
  open: id => open(id),
  message,
  currentDraft: () => workspaceEditor.current,
  focusQuestionEditor: () => {
    workspaceEditor.editors?.question.view.focus();
  },
  forgetDraft: id => {
    workspaceEditor.forgetDraft(id);
  },
  selectedTreeNode: () => tree.selectedNode(),
  refreshTree: (ids, extra) => tree.refresh(ids, extra ?? undefined),
  revealTree: id => tree.reveal(id),
  recordCreation: node => recordCreation(node),
  recordUndo: entry => recordUndo(entry),
  renderBreadcrumbs,
  refreshAnchors,
  refreshRelations: () => refreshRelations(),
  refreshCounts: () => refreshCounts(),
});

const nodeActionsDeps: NodeActionsDeps = {
  ask,
  request,
  enqueue,
  save,
  open,
  breadcrumbs: renderBreadcrumbs,
  emptyWorkspace,
  tree: {
    refresh: (ids, extra) => tree.refresh(ids, extra),
    reveal: id => tree.reveal(id),
    update: node => tree.update(node),
  },
  browser: {
    get visible() {
      return browser.visible;
    },
    close: () => browser.close(),
    refresh: () => browser.refresh(),
    showCreated: id => browser.showCreated(id),
  },
  session,
  currentCardId: () => workspaceEditor.current?.note.id ?? null,
  currentNote: () => workspaceEditor.current?.note ?? null,
  focusEditor: () => workspaceEditor.editors?.question.focus(),
  getDraft: id => workspaceEditor.getDraft(id),
  forgetDraft: id => {
    workspaceEditor.forgetDraft(id);
  },
  recordUndo: entry => recordUndo(entry),
  refreshAnchors,
  refreshRelations: () => refreshRelations(),
  refreshCounts: () => refreshCounts(),
  activeFolderId: () => activeFolderId,
  setActiveFolder: id => {
    activeFolderId = id;
  },
};
const newNode = (
  kind: 'folder' | 'topic' | 'material' | 'cloze',
  parentId: string | null,
  content?: string | AttachmentDocument,
  anchor?: { from: number; to: number; section: 'question' | 'answer'; revision: number },
  options?: { jump?: boolean; wrapId?: string; stayInBrowser?: boolean },
) => newNodeAction(nodeActionsDeps, kind, parentId, content, anchor, options);
const saveName = (node: TreeNode, title: string) => saveNameAction(nodeActionsDeps, node, title);
const recordCreation = (node: TreeNode) => recordCreationAction(nodeActionsDeps, node);
const createTopicInDefaultFolder = (content?: string | AttachmentDocument) =>
  createTopicInDefaultFolderAction(nodeActionsDeps, content);

const {
  loadLaunch,
  launchCurrent,
  setLaunch,
  moveNode,
  moveGroup,
  moveAsParent,
  refreshAfterDirectoryRemoval,
  remove,
} = createNodeOperations({
  request,
  directoryMove,
  trashRequest,
  studyRequest,
  enqueue,
  save,
  open,
  ask,
  message,
  confirmDelete: () => !!configuration.settings.confirmDelete,
  currentDraft: () => workspaceEditor.current,
  clearWorkspace: () => {
    workspaceEditor.clear();
  },
  emptyWorkspace,
  forgetDraft: id => {
    workspaceEditor.forgetDraft(id);
  },
  activeFolderId: () => activeFolderId,
  setActiveFolderId: id => {
    activeFolderId = id;
  },
  renderBreadcrumbs,
  recordUndo: entry => recordUndo(entry),
  refreshAnchors,
  refreshRelations: () => refreshRelations(),
  refreshCounts: () => refreshCounts(),
  session,
  tree: {
    get nodes() {
      return tree.nodes;
    },
    refresh: (ids, extra) => tree.refresh(ids, extra ?? undefined),
    reveal: id => tree.reveal(id),
    selectMany: ids => tree.selectMany(ids),
  },
  browser: {
    get visible() {
      return browser.visible;
    },
    refresh: () => browser.refresh(),
  },
});

const movePickerDeps: MovePickerDeps = {
  request,
  enqueue,
  save,
  message,
  ask,
  tree: { selectedForMove: node => tree.selectedForMove(node), refresh: ids => tree.refresh(ids) },
  moveNode,
  moveGroup: (ids, parentId, peerId, includeFolders) => moveGroup(ids, parentId, peerId, includeFolders),
  recordUndo: entry => recordUndo(entry),
  recordCreation,
  refreshAnchors,
  refreshRelations: () => refreshRelations(),
  refreshCounts: () => refreshCounts(),
  forgetDraft: id => {
    workspaceEditor.forgetDraft(id);
  },
  refreshAfterDirectoryRemoval,
  browser: {
    get visible() {
      return browser.visible;
    },
    refresh: () => browser.refresh(),
  },
  confirmDelete: () => !!configuration.settings.confirmDelete,
};
const showMovePicker = (node: TreeNode) => openMovePicker(movePickerDeps, node);
const showSelectionMenu = (nodes: TreeNode[], event: MouseEvent) => openSelectionMenu(movePickerDeps, nodes, event);

const anchorActions = createAnchorActions({
  request,
  enqueue,
  save,
  recordUndo,
  open: (id, source, force) => open(id, source, force, 'preserve'),
  current: () => workspaceEditor.current,
  editorFor: section => workspaceEditor.editors?.[section] ?? null,
  forgetDraft: id => workspaceEditor.forgetDraft(id),
  refreshAnchors,
  refreshRelations: () => refreshRelations(),
  refreshCounts: () => refreshCounts(),
  browser: {
    visible: () => browser.visible,
    hasUnsavedEdit: (id, content, answer) => browser.hasUnsavedEdit(id, content, answer),
    reloadEdit: id => browser.reloadEdit(id),
    refresh: () => browser.refresh(),
  },
  isDirected: id => {
    const draft = workspaceEditor.current;
    return (
      !!draft &&
      (anchorCache.get(draft.note.id) ?? []).some(anchor => anchor.highlight === 'related' && anchor.nodeId === id)
    );
  },
  pickRelatedCard: (draft, section, from, to, relation) => pickDirectedRelatedCard(draft, section, from, to, relation),
  pickDirectCard: (draft, section, from, to, role) => pickDirectCard(draft.note.id, role, { draft, section, from, to }),
  createDirectCard: (draft, section, from, to, role, kind) => {
    const editor = workspaceEditor.editors?.[section] ?? null;
    if (role === 'parent') {
      void createParentAbove(kind, draft, section, from, to, true);
      return;
    }
    if (kind === 'topic') {
      const anchor =
        section === 'answer' || draft.note.kind !== 'cloze'
          ? { from, to, section, revision: draft.note.revision }
          : undefined;
      void newNode('topic', draft.note.id, editor?.selectedDocument(), anchor);
      return;
    }
    void createExcerpt(
      draft,
      section,
      kind === 'cloze' ? 'cloze' : 'extract',
      from,
      to,
      editor?.selectedDocument(),
      true,
    );
  },
  placeDirectCard: (id, targetId, zone) => applyDirectPlacement({ ids: [id], targetId, zone }),
  pickPrerequisite: (draft, section, from, to, role) => pickHighlightedPrerequisite(draft, section, from, to, role),
  focusInMemoryTree: id => relationsPanel.focusCard(id),
  memoryFocus: () => relationsPanel.focusedCardId(),
  refreshMemory: () => refreshAfterLink('memory'),
  systemZone: () => windowFlags.mode === 'system',
});

const {
  refreshOcclusionViews,
  refreshAfterLink,
  applyDirectPlacement,
  pickDirectCard,
  relateMemoryCards,
  pickDirectedRelatedCard,
  pickHighlightedPrerequisite,
} = createRelationsBridge({
  mode: windowFlags.mode,
  request,
  directoryMove,
  relationRequest,
  enqueue,
  save,
  message,
  recordUndo,
  workspaceEditor,
  tree: () => tree,
  browser: () => browser,
  relationsPanel: () => relationsPanel,
  setActiveFolderId: id => {
    activeFolderId = id;
  },
  open,
  renderBreadcrumbs,
  refreshZoneTree,
  refreshRelations: () => refreshRelations(),
  refreshAnchors,
  refreshPrerequisiteQueues: () => refreshPrerequisiteQueues(),
});

const memoryTreeHost = $<HTMLDetailsElement>('card-relations');
const memoryTreeHome = memoryTreeHost.parentElement;
const relationsPanel = createMemoryTree(memoryTreeHost, {
  relate: relateMemoryCards,
  open: id => cardMenus.openMemoryCard(id),
  context: (item, selected, event) =>
    cardMenus.relationContext(
      item,
      selected,
      event,
      browser.visible ? browser.reviewMemoryCardId() : undefined,
      relationsPanel.hasDirectParent(),
    ),
  error: message,
});
function refreshRelations(): Promise<void> {
  const id = browser.visible
    ? browser.reviewMemoryCardId()
    : !soloCard && workspaceEditor.current !== null && workspaceEditor.current.note.kind !== 'folder'
      ? workspaceEditor.current.note.id
      : null;
  return relationsPanel.show(id);
}

const contextMenuDeps: ContextMenuDeps = {
  currentCardId: () => workspaceEditor.current?.note.id ?? null,
  session,
  tree: { selectedForMove: node => tree.selectedForMove(node) },
  focusInTree: soloCard
    ? null
    : {
        label:
          windowFlags.mode === 'review'
            ? t('在复习树中聚焦')
            : windowFlags.mode === 'system'
              ? t('在体系树中聚焦')
              : t('在待办树中聚焦'),
        run: async id => {
          await tree.reveal(id);
          await open(id);
        },
      },
  treeRefresh: parentId => tree.refresh([parentId]),
  browser: {
    get visible() {
      return browser.visible;
    },
    refresh: () => browser.refresh(),
    hasConflict: id => browser.hasConflict(id),
    openConflict: id => browser.openConflict(id),
  },
  showSelectionMenu: (nodes, event) => showSelectionMenu(nodes, event),
  showMovePicker: node => void showMovePicker(node),
  setActiveFolder: id => {
    activeFolderId = id;
  },
  newNode,
  rename: node => rename(node),
  openStatistics,
  openDeckSettings: folderId => openDeckSettings(folderId),
  openCardInfo,
  prerequisiteItems: id => cardMenus.prerequisiteItems(id),
  createRelated: (id, relation) => cardMenus.createRelated(id, relation),
  convertToRelated: id => cardMenus.convertToRelated(id),
  launchCurrent,
  setLaunch,
  loadLaunch,
  openTerminal: cwd => terminal.open(cwd),
  remove,
  ask,
  request,
  studyRequest,
  enqueue,
  save,
  message,
  recordUndo,
  refreshCounts: () => refreshCounts(),
  refreshAnchors,
  refreshRelations,
  open,
  patchCardFlags,
  applyCardBadge,
};
const context = (
  node: TreeNode | null,
  event: MouseEvent,
  inBrowser = false,
  extra: Array<[string, () => void]> = [],
): void => showContextMenu(contextMenuDeps, node, event, inBrowser, extra);
const browserTrashContext = (row: { id: string; kind: NodeKind; deletedAt: string | null }, event: MouseEvent): void =>
  showBrowserTrashContext(contextMenuDeps, row, event);

const directoryPane = $<HTMLDetailsElement>('directory-tree-pane');
const directoryToggle = $<HTMLButtonElement>('directory-toggle-all');
const zone = windowFlags.mode === 'review' || windowFlags.mode === 'system' ? windowFlags.mode : null;
const zoneTriage = zone
  ? mountZoneTriage(zone, $('zone-triage-bar'), {
      request,
      enqueue,
      ask,
      save,
      message,
      recordUndo,
      open: id => open(id, undefined, false, 'center'),
      changed: async id => {
        await refreshZoneTree();
        if (id) await tree.reveal(id);
        await refreshStudyView(false);
      },
      beforeStart: async () => {
        if (session.study) await session.stop();
      },
    })
  : null;
const zoneTree = zone
  ? createZoneTreeAdapter(zone, {
      request,
      enqueue,
      ask,
      positionMenu,
      openCardInfo,
      recordUndo,
      confirmDelete: () => configuration.settings.confirmZoneDelete !== false,
      disableConfirmDelete: async () => {
        configuration = await studyRequest('configSave', {
          settings: { ...configuration.settings, confirmZoneDelete: false },
          shortcuts: configuration.shortcuts,
        });
        applyConfiguration();
      },
      openDeckSettings: node => openDeckSettings(node.id, node),
      openDeckStatistics: node => openStatistics(node.id),
      renameCard: node => rename(node),
      removeCard: async node => {
        await remove(node, 'branch');
        await enqueue(async () => {
          await zoneTriage?.refreshQueue();
        });
      },
      focusTodoCard: async id => {
        await save();
        await window.reading.focusTodoCard(id);
      },
      focusSystemCard: async id => {
        await save();
        await window.reading.openSystemWindow(id);
      },
      startTriage: zoneTriage ? node => zoneTriage.start(node) : undefined,
      pick: (folders, excluded, root, move) =>
        chooseMoveFolder(movePickerDeps, id => move(id || null), { folders, excluded, root }),
      changed: async id => {
        await refreshZoneTree();
        if (id) await tree.reveal(id);
        await refreshStudyView(false);
      },
    })
  : null;
function renameTreeNode(node: TreeNode) {
  if (zoneTree && node.kind === 'folder') zoneTree.rename(node);
  else void rename(node);
}
const tree = new DirectoryTree(
  $('tree'),
  {
    select: node =>
      void enqueue(async () => {
        if (node.kind === 'folder') {
          if (tree.selectedNode()?.id !== node.id) return;
          if (zoneTree) {
            if (zone === 'review') activeReviewDeckId = node.id;
            return;
          }
          activeFolderId = node.id;
          if (browser.visible) browser.filterFolder(node.id);
        } else await open(node.id, undefined, false, 'selected');
      }),
    context: (node, event) => {
      if (zoneTree) zoneTree.context(node, node ? tree.selectedForMove(node) : [], event);
      else context(node, event);
    },
    rename: renameTreeNode,
    move: (nodes, parentId, peerId, allowCardParent, afterPeer) =>
      void enqueue(() =>
        zoneTree
          ? zoneTree.move(nodes, parentId, peerId, afterPeer)
          : moveGroup(
              nodes.map(node => node.id),
              parentId,
              peerId,
              true,
              allowCardParent,
              afterPeer,
            ),
      ),
    moveAsParent: (nodes, target) => (zoneTree ? zoneTree.moveAsParent(nodes, target) : moveAsParent(nodes, target)),
    deselect: () => {
      if (zone) activeReviewDeckId = undefined;
      else activeFolderId = null;
    },
    previewOutside: drag => relationsPanel.previewDirectoryDrop(drag),
    dropOutside: (ids, x, y) => relationsPanel.dropFromDirectory(ids, x, y),
  },
  directoryToggle,
  zoneTree
    ? { request: zoneTree.request, pinnedRootId: zoneTree.pinnedRootId, allowCardNesting: zone !== 'review' }
    : {},
);
tree.setCountsMode(zoneTree?.countsMode ?? 'reading');
if (zoneTree) {
  $('directory-tree-title').textContent = zoneTree.title;
  document.querySelector<HTMLElement>('[popovertarget="directory-filters"]')!.hidden = true;
}
async function refreshZoneTree() {
  await tree.refreshOpenBranches();
  if (activeReviewDeckId && zoneTree) {
    const path = await zoneTree.request<TreeNode[]>('directoryPath', { id: activeReviewDeckId });
    if (!path.length) activeReviewDeckId = undefined;
  }
  await zoneTriage?.refreshContainers();
  const current = workspaceEditor.current;
  if (current) await renderBreadcrumbs(current.note);
}

const directoryPanel = bindDirectoryControls({
  el: $,
  request,
  enqueue,
  message,
  tree,
  directoryPane,
  directoryToggle,
  zoneSearch: zoneTree?.search,
  soloBrowser,
  open,
  openMemoryCard: id => cardMenus.openMemoryCard(id),
});

const {
  applyConfiguration,
  applyDirectory,
  toggleDirectory,
  applyDirectoryTypes,
  refreshCounts,
  refreshPrerequisiteQueues,
  refreshStudyView,
  openPreferences,
  openDeckSettings,
  cardMenus,
} = createAppPanels({
  el: $,
  zone,
  soloBrowser,
  soloCard,
  soloWindow,
  request,
  studyRequest,
  enqueue,
  save,
  message,
  recordUndo,
  workspaceEditor,
  session,
  tree,
  browser: () => browser,
  outline,
  relationsPanel,
  statistics,
  cardTags,
  hasZoneTree: !!zoneTree,
  zoneCounts: zoneTree?.counts,
  getConfiguration: () => configuration,
  setConfiguration: next => {
    configuration = next;
  },
  getDirectoryCollapsed: () => directoryCollapsed,
  setDirectoryCollapsed: next => {
    directoryCollapsed = next;
  },
  getDirectoryTypes: () => directoryTypes,
  applyEditorFontSize,
  open,
  setReturnCard,
  openCardInfo,
  pickDirectCard,
  refreshAfterLink,
  refreshOcclusionViews,
  refreshZoneTree,
  refreshRelations,
  patchCardFlags,
  applyCardBadge,
});

const browser = createAppBrowser({
  browserZone: windowFlags.browseZone,
  soloBrowser,
  el: $,
  request,
  studyRequest,
  trashRequest,
  enqueue,
  save,
  ask,
  message,
  recordUndo,
  workspaceEditor,
  session,
  tree,
  memoryTreeHost,
  memoryTreeHome,
  showRelations: id => relationsPanel.show(id),
  movePickerDeps,
  contextMenuDeps,
  browserTrashContext,
  moveGroup,
  moveAsParent,
  open,
  emptyWorkspace,
  refreshAnchors,
  refreshCounts,
  refreshRelations,
  applyDirectory,
});

const switcher = mountSwitcher({ request, enqueue, open, error: message });
const showLinkPicker = createLinkPicker({ request, enqueue, open });
async function navigateBack(): Promise<void> {
  await navHistory.back(id => open(id));
}
async function navigateForward(): Promise<void> {
  await navHistory.forward(id => open(id));
}

bindAppShortcuts({
  getState: () => ({
    study: session.study,
    editing: session.editing,
    answerShown: session.answerShown,
    currentCardId: workspaceEditor.current?.note.id ?? null,
    hasTaggableCard: !!workspaceEditor.current && workspaceEditor.current.note.kind !== 'folder',
    mode: windowFlags.mode,
    soloWindow,
    browserVisible: browser.visible,
  }),
  getConfiguration: () => configuration,
  getCurrentDraft: () => workspaceEditor.current,
  getSelectedNode: () => tree.selectedNode(),
  getDirectoryCollapsed: () => directoryCollapsed,
  getZone: () => zone,
  directoryPanel,
  contextMenu: $('context-menu'),
  ignoreKeysOn: () => editorModeButton,
  focusedEditor,
  focusedTableCell,
  commitFocusedTableCell,
  session,
  enqueue,
  undoLatest,
  cancelReselection: () => anchorActions.cancelReselection(),
  hideStudyMenu,
  createExcerpt: (draft, section, kind, from, to, selected, fromEditor) =>
    createExcerpt(draft, section, kind, from, to, selected as AttachmentDocument | undefined, fromEditor),
  createParentAbove,
  showRelatedMenu: (draft, section, from, to, event) => anchorActions.showRelatedMenu(draft, section, from, to, event),
  toggleDirectory,
  clearTreeSelection: () => tree.clearSelection(),
  clearRelationsSelection: () => relationsPanel.clearSelection(),
  directChildParent,
  newNode: (kind, parentId, content, anchor) =>
    newNode(kind, parentId, content as AttachmentDocument | undefined, anchor),
  createTopicInDefaultFolder: content => createTopicInDefaultFolder(content as AttachmentDocument | undefined),
  navigateBack,
  navigateForward,
  revealInTree: id => tree.reveal(id),
  showSwitcher: () => switcher.show(),
  toggleCardTags: () => cardTags.toggle(true),
  saveAndRefreshCounts: async () => {
    await save();
    await refreshCounts();
  },
  renameNode: renameTreeNode,
  collapseAll: async () => tree.collapseAll(),
  removeNode: remove,
  toggleHighlightKey,
  openPreferences,
});

bindWindowEvents({
  mode: windowFlags.mode,
  zone,
  hasZoneTree: !!zoneTree,
  soloBrowser,
  soloCard,
  soloWindow,
  request,
  studyRequest,
  enqueue,
  open,
  save,
  emptyWorkspace,
  commitFocusedTableCell,
  workspaceEditor,
  session,
  tree,
  browser,
  zoneTriage,
  setActiveReviewDeckId: id => {
    activeReviewDeckId = id;
  },
  setActiveFolderId: id => {
    activeFolderId = id;
  },
  setPinnedReturnCardId: id => {
    pinnedReturnCardId = id;
  },
  setConfiguration: next => {
    configuration = next;
  },
  applyConfiguration,
  renderBreadcrumbs,
  refreshCounts,
  refreshRelations,
  refreshAnchors,
  refreshStudyView,
  refreshZoneTree,
  refreshAfterDirectoryRemoval,
  recordCreation,
});

mountZoneShell({
  mode: windowFlags.mode,
  zone,
  enqueue,
  save,
  shortcutTitle,
  focusedFolder: () => activeFolderId || undefined,
  activeReviewDeck: () => activeReviewDeckId,
  focusedCard: () =>
    session.study?.item?.id ||
    workspaceEditor.current?.note.id ||
    (tree.selectedNode()?.kind !== 'folder' ? tree.selectedNode()?.id : null) ||
    null,
  toggleDirectory,
  toggleReviewSession: async () => {
    if (!session.study) zoneTriage?.stop();
    await session.toggle('cards', activeReviewDeckId);
  },
  toggleReadingSession: () => session.toggle('reading', activeFolderId || undefined),
  openStatistics,
  openTrash: () => trash.open(),
  openPreferences,
});

mountSyncIndicator({
  read: () => window.reading.syncStatus(true),
  openSettings: () => void openPreferences('sync'),
  notify: message,
});
mountLibrarySwitcher({
  button: $<HTMLButtonElement>('library-switcher'),
  menu: $('context-menu'),
  ask,
  save,
  message,
  enabled: windowFlags.mode === 'main',
});
installScrollbarSizing();
bindAppChromeAndBoot({
  windowFlags,
  zone,
  hasZoneTree: !!zoneTree,
  soloCard,
  soloWindow,
  el: $,
  request,
  studyRequest,
  enqueue,
  ask,
  message,
  workspaceEditor,
  session,
  tree,
  browser,
  setConfiguration: next => {
    configuration = next;
  },
  applyConfiguration,
  setDirectoryCollapsed: next => {
    directoryCollapsed = next;
  },
  applyDirectory,
  applyEditorFontSize,
  getFontSize: () => fontSize,
  getConfiguration: () => configuration,
  getDirectoryTypes: () => directoryTypes,
  setDirectoryTypes: next => {
    directoryTypes = next;
  },
  applyDirectoryTypes,
  setActiveFolderId: id => {
    activeFolderId = id;
  },
  open,
  emptyWorkspace,
  refreshCounts,
  undoLatest,
  hideStudyMenu,
  toggleHighlightKey,
});
