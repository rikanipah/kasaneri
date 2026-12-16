import { COMMANDS, shortcutFromEvent, type CommandId } from '../../core/settings';
import type { StudySnapshot } from '../../core/model';

/** 键盘层只认这些状态，动作实现在 app.ts。 */
export type ShortcutState = {
  study: StudySnapshot | null;
  editing: boolean;
  answerShown: boolean;
  currentCardId: string | null;
  treeReading?: 'cloze' | 'topic' | 'material';
  hasTaggableCard: boolean;
  mode: 'main' | 'review' | 'system' | 'card' | 'browser' | 'add' | 'stats' | 'graph';
  soloWindow: boolean;
  browserVisible: boolean;
};

export type ShortcutActions = {
  undoLatest(): void;
  redoLatest(): void;

  editorCanUndo?: () => boolean;
  undoShortcut(): string;

  shortcutOf(id: CommandId): string;

  escape(): void;
  excerpt(kind: 'extract' | 'cloze'): void;

  newParent(kind: 'topic' | 'cloze' | 'material'): void;

  relatedCard(): void;
  toggleReading(): void;
  toggleDirectory(): void;
  clearTreeSelection(): void;
  browse(): void;
  showAnswer(): void;
  grade(rating: 1 | 2 | 3 | 4): void;
  read(action: 'read' | 'later' | 'soon' | 'dismiss'): void;
  enroll(): void;
  blank(event: KeyboardEvent): void;
  navBack(): void;
  navForward(): void;
  stopCard(): void;
  pauseReview(): void;
  bury(): void;
  revealInTree(): void;
  editCard(): void;
  wrap(kind: 'bold' | 'italic'): void;
  search(): void;
  cardTags(): void;
  save(): void;
  rename(): void;
  collapseAll(): void;
  deleteCurrentCard(): void;
  toggleHighlightAll(): void;
  addReadingPoint(): void;
  toggleHighlightReadingPoint(): void;
  preferences(tab: 'settings' | 'shortcuts'): void;
};

export type ShortcutDeps = {
  state: () => ShortcutState;

  focusedEditor: () => { section: 'question' | 'answer' } | null;

  ignoreKeysOn: () => HTMLElement | null;
  actions: ShortcutActions;
};

const directoryCommands = new Set<CommandId>([
  'toggleReading',
  'blank',
  'extract',
  'cloze',
  'parentTopic',
  'parentCloze',
  'parentExtract',
]);

export function installShortcuts(deps: ShortcutDeps): void {
  const { actions } = deps;

  document.addEventListener(
    'keydown',
    event => {
      if (event.isComposing || document.querySelector('dialog[open]')) return;
      if ((event.target as Element)?.closest('input,textarea,select,.md-cell-input')) return;

      if ((event.target as Element)?.closest('.cm-editor') && actions.editorCanUndo?.()) return;
      const shortcut = actions.undoShortcut();
      const key = shortcutFromEvent(event);
      const redo =
        (key === 'Ctrl+Y' || key === 'Ctrl+Shift+Z') &&
        !!(event.target as Element)?.closest('#workspace') &&
        !COMMANDS.some(command => actions.shortcutOf(command.id) === key);
      if (!redo && (!shortcut || key !== shortcut)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (redo) actions.redoLatest();
      else actions.undoLatest();
    },
    true,
  );

  document.addEventListener(
    'keydown',
    event => {
      if (event.isComposing) return;
      const inTableCell = !!(event.target as Element)?.closest('.md-cell-input');
      if (inTableCell && event.defaultPrevented) return;
      const key = shortcutFromEvent(event);
      const search = (event.target as Element)?.closest('.tree-search:popover-open');
      if (search && key !== actions.shortcutOf('clearDirectorySelection')) return;
      if (event.key === 'Escape') actions.escape();
      if (document.querySelector('dialog[open]')) return;
      const ignore = deps.ignoreKeysOn();
      if (event.target === ignore && (event.key === 'Enter' || event.code === 'Space')) return;

      const matching = COMMANDS.filter(command => actions.shortcutOf(command.id) === key && key);
      const state = deps.state();
      const isActual = state.study?.item?.id === state.currentCardId;
      const editable = (event.target as Element)?.closest('input,textarea,[contenteditable="true"]');
      const command = matching.find(candidate => {
        if ((state.mode === 'review' || state.mode === 'system') && directoryCommands.has(candidate.id)) return false;
        if (candidate.id === 'clearDirectorySelection') return !state.soloWindow && !state.browserVisible;
        if (candidate.scope === 'editor')
          return inTableCell ? candidate.id === 'bold' || candidate.id === 'italic' : !!deps.focusedEditor();

        if (candidate.scope === 'card') {
          if (candidate.id === 'editCard') return !!state.study && isActual && state.study.item?.kind === 'fsrs';
          if (candidate.id === 'buryCard' && (editable || event.repeat)) return false;
          return !!state.study && isActual && state.study.item?.kind === 'fsrs' && !state.editing;
        }
        if (candidate.scope === 'reading' && !isActual)
          return (
            !!state.treeReading &&
            !!state.currentCardId &&
            state.mode === 'main' &&
            !state.soloWindow &&
            !state.browserVisible &&
            !state.editing &&
            !event.repeat &&
            (candidate.id === 'readDone' ||
              candidate.id === 'readLater' ||
              (candidate.id === 'readDismiss' && state.treeReading !== 'cloze')) &&
            (key.includes('+') || (!editable && !/^\d$/.test(key)) || /^F\d+$/.test(key))
          );
        if (candidate.scope === 'reading')
          return (
            !!state.study &&
            isActual &&
            state.study.item?.kind === 'reading' &&
            (candidate.id !== 'enrollCard' || (state.study.item.isTest && !state.study.item.dismissed)) &&
            (key.includes('+') || (!editable && !/^\d$/.test(key)) || /^F\d+$/.test(key))
          );
        if (candidate.id === 'deleteCurrentCard') {
          return (
            !!state.currentCardId &&
            !state.soloWindow &&
            !state.browserVisible &&
            !inTableCell &&
            !(event.target as Element)?.closest('input,textarea,select')
          );
        }
        if (candidate.id === 'cardTags') return state.hasTaggableCard && !state.browserVisible;
        if (candidate.id === 'toggleHighlightAll' || candidate.id === 'toggleHighlightReadingPoint')
          return !!state.currentCardId && !state.browserVisible;
        if (candidate.id === 'undoReview') return false;
        return true;
      });
      if (!command) return;
      event.preventDefault();
      event.stopImmediatePropagation();

      switch (command.id) {
        case 'extract':
          actions.excerpt('extract');
          return;
        case 'cloze':
          actions.excerpt('cloze');
          return;
        case 'parentTopic':
          actions.newParent('topic');
          return;
        case 'parentCloze':
          actions.newParent('cloze');
          return;
        case 'parentExtract':
          actions.newParent('material');
          return;
        case 'relatedCard':
          actions.relatedCard();
          return;
        case 'toggleReading':
          actions.toggleReading();
          return;
        case 'toggleDirectory':
          actions.toggleDirectory();
          return;
        case 'clearDirectorySelection':
          if (!event.repeat) actions.clearTreeSelection();
          return;
        case 'browse':
          actions.browse();
          return;
        case 'showAnswer':
          actions.showAnswer();
          return;
        case 'again':
          actions.grade(1);
          return;
        case 'hard':
          actions.grade(2);
          return;
        case 'good':
          actions.grade(3);
          return;
        case 'easy':
          actions.grade(4);
          return;
        case 'readDone':
          actions.read('read');
          return;
        case 'readLater':
          actions.read('later');
          return;
        case 'readSoon':
          actions.read('soon');
          return;
        case 'readDismiss':
          actions.read('dismiss');
          return;
        case 'enrollCard':
          actions.enroll();
          return;
        case 'blank':
          if (!event.repeat) actions.blank(event);
          return;
        case 'navBack':
          actions.navBack();
          return;
        case 'navForward':
          actions.navForward();
          return;
        case 'stopCard':
          actions.stopCard();
          return;
        case 'pauseReview':
          actions.pauseReview();
          return;
        case 'buryCard':
        case 'buryReadingCard':
          if (!event.repeat) actions.bury();
          return;
        case 'revealInTree':
          actions.revealInTree();
          return;
        case 'editCard':
          actions.editCard();
          return;
        case 'bold':
          actions.wrap('bold');
          return;
        case 'italic':
          actions.wrap('italic');
          return;
        case 'search':
          actions.search();
          return;
        case 'cardTags':
          if (!event.repeat) actions.cardTags();
          return;
        case 'save':
          actions.save();
          return;
        case 'rename':
          actions.rename();
          return;
        case 'collapseAll':
          actions.collapseAll();
          return;
        case 'deleteCurrentCard':
          if (!event.repeat) actions.deleteCurrentCard();
          return;
        case 'toggleHighlightAll':
          if (!event.repeat) actions.toggleHighlightAll();
          return;
        case 'addReadingPoint':
          if (!event.repeat) actions.addReadingPoint();
          return;
        case 'toggleHighlightReadingPoint':
          if (!event.repeat) actions.toggleHighlightReadingPoint();
          return;
        case 'settings':
          actions.preferences('settings');
          return;
        case 'shortcuts':
          actions.preferences('shortcuts');
          return;
        default:
          return;
      }
    },
    true,
  );
}
