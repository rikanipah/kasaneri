/** 主工作区编译期核心容器：托管即时初始化基础核、事件总线与共享状态（零运行时字符串槽位）。 */
import { t } from '../../core/i18n';
import type {
  ActionName,
  Anchor,
  BridgeRequest,
  DirectoryMoveRequest,
  HighlightVisibility,
  RelationRequest,
  StudyRequest,
  TrashRequest,
} from '../../core/model';
import { DEFAULT_SETTINGS, DEFAULT_SHORTCUTS, type CommandId } from '../../core/settings';
import type { Configuration } from '../preferences';
import { createAskDialog as makeAskDialog, createUndoStack, type Draft } from '../primitives';
import type { TreeType } from '../trees';
import { readWindowFlags, type WindowFlags } from './card-window';
import { WorkspaceEventBus } from './events';
import { createNavigationHistory } from './navigation';
import type { CardFlags } from './session';
import { TerminalDialog } from './terminal';
import { renderCardStateBadge } from './workspace-chrome';

export interface WorkspaceCore {
  readonly $: <T extends HTMLElement = HTMLElement>(id: string) => T;
  readonly bus: WorkspaceEventBus;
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
  readonly ask: ReturnType<typeof makeAskDialog>;
  readonly message: (text: string) => void;
  readonly enqueue: (action: () => Promise<void>) => Promise<void>;
  readonly shortcutKey: (id: CommandId) => string;
  readonly shortcutTitle: (label: string, id: CommandId) => string;
  readonly hideStudyMenu: () => void;
  readonly setDraftReader: (reader: () => Draft | null) => void;
  readonly applyCardBadge: () => void;
  readonly patchCardFlags: (id: string, patch: CardFlags) => void;
  readonly clearCardFlags: (id: string) => void;

  fontSize: number;
  configuration: Configuration;
  activeFolderId: string | null;
  directoryCollapsed: boolean;
  pinnedReturnCardId: string | null;
  activeReviewDeckId: string | undefined;
  directoryTypes: TreeType[];
  highlights: HighlightVisibility;
  openedReadingPosition: { id: string; position: number } | null;
  memoryTreeHome: HTMLElement | null;
}

/** 创建主工作区即时初始化核。 */
export function createWorkspaceCore(): WorkspaceCore {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const bus = new WorkspaceEventBus();
  const request: BridgeRequest = (action: ActionName, payload?: unknown) => window.reading.request(action, payload);
  const windowFlags = readWindowFlags(location.search);
  const zone = windowFlags.mode === 'review' || windowFlags.mode === 'system' ? windowFlags.mode : null;
  const cardFlags = new Map<string, CardFlags>();
  let queue = Promise.resolve();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let readCurrentDraft: () => Draft | null = () => null;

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

  const core: WorkspaceCore = {
    $,
    bus,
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
        return core.configuration?.shortcuts?.[id] || '';
      } catch {
        return '';
      }
    },
    shortcutTitle: (label: string, id: CommandId) => {
      const key = core.shortcutKey(id);
      const text = t(label);
      return key ? t('{0}（快捷键 {1}）', text, key) : text;
    },
    hideStudyMenu: () => {
      $('study-more-menu').hidden = true;
      $('study-more').setAttribute('aria-expanded', 'false');
    },
    setDraftReader: reader => {
      readCurrentDraft = reader;
    },
    applyCardBadge: () => {
      const current = readCurrentDraft();
      const id = current?.note.id;
      renderCardStateBadge(current, id ? cardFlags.get(id) : undefined);
    },
    patchCardFlags: (id: string, patch: CardFlags) => {
      cardFlags.set(id, { ...(cardFlags.get(id) || {}), ...patch });
    },
    clearCardFlags: (id: string) => {
      cardFlags.delete(id);
    },
    fontSize: DEFAULT_SETTINGS.fontSize,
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
    highlights: { extract: true, cloze: true, topic: true, related: true, prerequisite: true, readingPoint: true },
    openedReadingPosition: null,
    memoryTreeHome: null,
  };

  return core;
}
