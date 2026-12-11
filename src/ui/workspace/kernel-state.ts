/** 主工作区运行时状态容器：托管即时初始化基础核、可变状态与显式组件注册槽。 */
import { t } from '../../core/i18n';
import type {
  ActionName,
  Anchor,
  BridgeRequest,
  HighlightVisibility,
  Material,
  NodeKind,
  TreeNode,
} from '../../core/model';
import type { AttachmentDocument } from '../../core/attachment-document';
import { DEFAULT_SETTINGS, DEFAULT_SHORTCUTS, type CommandId } from '../../core/settings';
import type { RelationRequest, TrashRequest } from '../../data/contracts';
import type { DirectoryMoveRequest } from '../../data/directory-moves';
import type { StudyRequest } from '../../study/contracts';
import type { mountHeadingOutline } from '../editor';
import type { Configuration, TrashDialog } from '../preferences';
import type { StatisticsDialog } from '../statistics';
import type { DirectoryTree, TreeType } from '../trees';
import type { createMemoryTree } from '../../features/memory';
import type { createZoneTreeAdapter, mountZoneTriage } from '../../features/zone-tree';
import type { createAskDialog } from '../primitives';
import type { createLinkPicker, mountSwitcher, MovePickerDeps } from '../browser';
import type { ContextMenuDeps } from '../primitives';
import { createAskDialog as makeAskDialog, createUndoStack } from '../primitives';
import type { createAnchorActions } from './anchor-actions';
import type { createAppBrowser } from './app-browser';
import type { createEditorMounter } from './app-editor-mount';
import type { bindDirectoryControls, createAppPanels } from './app-panels';
import type { createRelationsBridge } from './app-relations';
import type { createUndoBridge } from './app-undo';
import type { createCardCreators } from './card-creation';
import type { mountCardTags } from './card-tags';
import { readWindowFlags, type WindowFlags } from './card-window';
import { createNavigationHistory } from './navigation';
import type { NodeActionsDeps } from './node-actions';
import type { createNodeOperations } from './node-operations';
import type { CardFlags, StudySession } from './session';
import { TerminalDialog } from './terminal';
import { renderCardStateBadge } from './workspace-chrome';
import type { WorkspaceEditor } from './workspace-editor';
import type { WorkspaceViewDeps } from './workspace-view';

/** 需在各控制器挂载后才就绪的组件句柄与动作注册槽。 */
export interface AppKernelSlots {
  statistics: StatisticsDialog;
  trash: TrashDialog;
  workspaceEditor: WorkspaceEditor;
  outline: ReturnType<typeof mountHeadingOutline>;
  session: StudySession;
  editorMount: ReturnType<typeof createEditorMounter>;
  undo: ReturnType<typeof createUndoBridge>;
  workspaceViewDeps: WorkspaceViewDeps;
  renderBreadcrumbs: (note: Material) => Promise<void>;
  selectSource: (source: Anchor) => void;
  refreshAnchors: () => Promise<void>;
  cardTags: ReturnType<typeof mountCardTags>;
  cardCreators: ReturnType<typeof createCardCreators>;
  nodeActionsDeps: NodeActionsDeps;
  newNode: (
    kind: 'folder' | 'topic' | 'material' | 'cloze',
    parentId: string | null,
    content?: string | AttachmentDocument,
    anchor?: { from: number; to: number; section: 'question' | 'answer'; revision: number },
    options?: { jump?: boolean; wrapId?: string; stayInBrowser?: boolean },
  ) => Promise<void>;
  saveName: (node: TreeNode, title: string) => Promise<void>;
  recordCreation: (node: TreeNode) => void;
  createTopicInDefaultFolder: (content?: string | AttachmentDocument) => Promise<void>;
  nodeOps: ReturnType<typeof createNodeOperations>;
  movePickerDeps: MovePickerDeps;
  showMovePicker: (node: TreeNode) => void;
  showSelectionMenu: (nodes: TreeNode[], event: MouseEvent) => void;
  anchorActions: ReturnType<typeof createAnchorActions>;
  relations: ReturnType<typeof createRelationsBridge>;
  memoryTreeHost: HTMLDetailsElement;
  relationsPanel: ReturnType<typeof createMemoryTree>;
  contextMenuDeps: ContextMenuDeps;
  contextMenu: (
    node: TreeNode | null,
    event: MouseEvent,
    inBrowser?: boolean,
    extra?: Array<[string, () => void]>,
  ) => void;
  browserTrashContext: (row: { id: string; kind: NodeKind; deletedAt: string | null }, event: MouseEvent) => void;
  tree: DirectoryTree;
  renameTreeNode: (node: TreeNode) => void;
  directoryPanel: ReturnType<typeof bindDirectoryControls>;
  panels: ReturnType<typeof createAppPanels>;
  browser: ReturnType<typeof createAppBrowser>;
  switcher: ReturnType<typeof mountSwitcher>;
  showLinkPicker: ReturnType<typeof createLinkPicker>;
  openCardInfo: (id: string) => Promise<void>;
  openStatistics: (folderId?: string) => Promise<void>;
  refreshRelations: () => Promise<void>;
  refreshZoneTree: () => Promise<void>;
  navigateBack: () => Promise<void>;
  navigateForward: () => Promise<void>;
}

export type AppKernelSlotMap = { [K in keyof AppKernelSlots]: AppKernelSlots[K] | null };

export interface AppKernel {
  readonly $: <T extends HTMLElement = HTMLElement>(id: string) => T;
  readonly request: BridgeRequest;
  readonly studyRequest: StudyRequest;
  readonly trashRequest: TrashRequest;
  readonly directoryMove: DirectoryMoveRequest;
  readonly relationRequest: RelationRequest;
  readonly windowFlags: WindowFlags;
  readonly zone: 'review' | 'system' | null;
  readonly soloCard: string | null;
  readonly soloBrowser: boolean;
  readonly soloWindow: boolean;
  readonly cardFlags: Map<string, CardFlags>;
  readonly anchorCache: Map<string, Anchor[]>;
  readonly terminal: TerminalDialog;
  readonly undoStack: ReturnType<typeof createUndoStack>;
  readonly navHistory: ReturnType<typeof createNavigationHistory>;
  readonly ask: ReturnType<typeof createAskDialog>;
  readonly message: (text: string) => void;
  readonly enqueue: (action: () => Promise<void>) => Promise<void>;
  readonly shortcutKey: (id: CommandId) => string;
  readonly shortcutTitle: (label: string, id: CommandId) => string;
  readonly hideStudyMenu: () => void;
  readonly applyCardBadge: () => void;
  readonly patchCardFlags: (id: string, patch: CardFlags) => void;
  readonly clearCardFlags: (id: string) => void;
  readonly slots: AppKernelSlotMap;
  readonly slot: <K extends keyof AppKernelSlots>(name: K) => AppKernelSlots[K];
  readonly bind: <K extends keyof AppKernelSlots>(name: K, value: AppKernelSlots[K]) => AppKernelSlots[K];

  fontSize: number;
  configuration: Configuration;
  activeFolderId: string | null;
  directoryCollapsed: boolean;
  pinnedReturnCardId: string | null;
  activeReviewDeckId: string | undefined;
  directoryTypes: TreeType[];
  highlights: HighlightVisibility;
  openedReadingPosition: { id: string; position: number } | null;
  zoneTriage: ReturnType<typeof mountZoneTriage> | null;
  zoneTree: ReturnType<typeof createZoneTreeAdapter> | null;
  memoryTreeHome: HTMLElement | null;
}

function createEmptySlots(): AppKernelSlotMap {
  return {
    statistics: null,
    trash: null,
    workspaceEditor: null,
    outline: null,
    session: null,
    editorMount: null,
    undo: null,
    workspaceViewDeps: null,
    renderBreadcrumbs: null,
    selectSource: null,
    refreshAnchors: null,
    cardTags: null,
    cardCreators: null,
    nodeActionsDeps: null,
    newNode: null,
    saveName: null,
    recordCreation: null,
    createTopicInDefaultFolder: null,
    nodeOps: null,
    movePickerDeps: null,
    showMovePicker: null,
    showSelectionMenu: null,
    anchorActions: null,
    relations: null,
    memoryTreeHost: null,
    relationsPanel: null,
    contextMenuDeps: null,
    contextMenu: null,
    browserTrashContext: null,
    tree: null,
    renameTreeNode: null,
    directoryPanel: null,
    panels: null,
    browser: null,
    switcher: null,
    showLinkPicker: null,
    openCardInfo: null,
    openStatistics: null,
    refreshRelations: null,
    refreshZoneTree: null,
    navigateBack: null,
    navigateForward: null,
  };
}

/** 创建主工作区共享状态容器。 */
export function createAppKernel(): AppKernel {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const request: BridgeRequest = (action: ActionName, payload?: unknown) => window.reading.request(action, payload);
  const windowFlags = readWindowFlags(location.search);
  const zone = windowFlags.mode === 'review' || windowFlags.mode === 'system' ? windowFlags.mode : null;
  const cardFlags = new Map<string, CardFlags>();
  const slots = createEmptySlots();
  let queue = Promise.resolve();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  const slot = <K extends keyof AppKernelSlots>(name: K): AppKernelSlots[K] => {
    const value = slots[name];
    if (value === null) throw new Error(`Workspace slot "${name}" accessed before mount`);
    return value;
  };

  const bind = <K extends keyof AppKernelSlots>(name: K, value: AppKernelSlots[K]): AppKernelSlots[K] => {
    slots[name] = value;
    return value;
  };

  const message = (text: string): void => {
    $('notice').textContent = text;
    $('notice').hidden = !text;
    if (noticeTimer) clearTimeout(noticeTimer);
    if (text) {
      noticeTimer = setTimeout(() => {
        $('notice').hidden = true;
        $('notice').textContent = '';
      }, 3500);
    }
  };
  window.reading.onStorageError(message);

  const enqueue = (action: () => Promise<void>): Promise<void> => {
    queue = queue.then(action).catch(error => message(error.message || String(error)));
    return queue;
  };

  const kernel: AppKernel = {
    $,
    request,
    studyRequest: request,
    trashRequest: request,
    directoryMove: request,
    relationRequest: request,
    windowFlags,
    zone,
    soloCard: windowFlags.cardId,
    soloBrowser: windowFlags.mode === 'browser',
    soloWindow: windowFlags.isSolo,
    cardFlags,
    anchorCache: new Map<string, Anchor[]>(),
    terminal: new TerminalDialog(),
    undoStack: createUndoStack(),
    navHistory: createNavigationHistory(200),
    ask: makeAskDialog($),
    message,
    enqueue,
    shortcutKey: (id: CommandId) => {
      try {
        return kernel.configuration?.shortcuts?.[id] || '';
      } catch {
        return '';
      }
    },
    shortcutTitle: (label: string, id: CommandId) => {
      const key = kernel.shortcutKey(id);
      const text = t(label);
      return key ? t('{0}（快捷键 {1}）', text, key) : text;
    },
    hideStudyMenu: () => {
      $('study-more-menu').hidden = true;
      $('study-more').setAttribute('aria-expanded', 'false');
    },
    applyCardBadge: () => {
      const current = slots.workspaceEditor?.current ?? null;
      const id = current?.note.id;
      renderCardStateBadge(current, id ? cardFlags.get(id) : undefined);
    },
    patchCardFlags: (id: string, patch: CardFlags) => {
      cardFlags.set(id, { ...(cardFlags.get(id) || {}), ...patch });
    },
    clearCardFlags: (id: string) => {
      cardFlags.delete(id);
    },
    slots,
    slot,
    bind,
    fontSize: 16,
    configuration: {
      settings: { ...DEFAULT_SETTINGS },
      shortcuts: { ...DEFAULT_SHORTCUTS },
      algorithm: '',
    },
    activeFolderId: null,
    directoryCollapsed: false,
    pinnedReturnCardId: null,
    activeReviewDeckId: undefined,
    directoryTypes: ['topic', 'material', 'cloze'],
    highlights: { extract: true, cloze: true, topic: true, related: true, prerequisite: true },
    openedReadingPosition: null,
    zoneTriage: null,
    zoneTree: null,
    memoryTreeHome: null,
  };

  return kernel;
}
