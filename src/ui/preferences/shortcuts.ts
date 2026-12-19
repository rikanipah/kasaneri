/** 匹配快捷键与可用范围，只向工作区发送命令编号。 */
import { COMMANDS, shortcutFromEvent, type CommandId } from '../../core/settings';
import type { StudySnapshot } from '../../core/model';

/** 键盘层仅查询当前焦点和会话状态。 */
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

export type ShortcutCommand = CommandId | 'escape' | 'redoLatest';

export type ShortcutDeps = {
  state: () => ShortcutState;
  hasEditorFocus: () => boolean;
  ignoreKeysOn: () => HTMLElement | null;
  editorCanUndo?: () => boolean;
  shortcutOf: (id: CommandId) => string;
  dispatch: (command: ShortcutCommand) => void;
};

const singlePress = new Set<CommandId>([
  'clearDirectorySelection',
  'blank',
  'buryCard',
  'buryReadingCard',
  'cardTags',
  'deleteCurrentCard',
  'toggleHighlightAll',
  'addReadingPoint',
  'toggleHighlightReadingPoint',
]);

const directoryCommands = new Set<CommandId>([
  'toggleReading',
  'blank',
  'extract',
  'cloze',
  'parentTopic',
  'parentCloze',
  'parentExtract',
]);

function installHistoryKeys(
  shortcutOf: ShortcutDeps['shortcutOf'],
  dispatch: (command: 'undoReview' | 'redoLatest') => void,
  editorCanUndo?: () => boolean,
): void {
  document.addEventListener(
    'keydown',
    event => {
      if (event.isComposing || document.querySelector('dialog[open]')) return;
      if ((event.target as Element)?.closest('input,textarea,select,.md-cell-input')) return;

      if ((event.target as Element)?.closest('.cm-editor') && editorCanUndo?.()) return;
      const shortcut = shortcutOf('undoReview');
      const key = shortcutFromEvent(event);
      const redo =
        (key === 'Ctrl+Y' || key === 'Ctrl+Shift+Z') &&
        !!(event.target as Element)?.closest('#workspace') &&
        !COMMANDS.some(command => shortcutOf(command.id) === key);
      if (!redo && (!shortcut || key !== shortcut)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dispatch(redo ? 'redoLatest' : 'undoReview');
    },
    true,
  );
}

export function installShortcuts(deps: ShortcutDeps): void {
  const { shortcutOf, dispatch } = deps;
  installHistoryKeys(shortcutOf, dispatch, deps.editorCanUndo);
  document.addEventListener(
    'keydown',
    event => {
      if (event.isComposing) return;
      const inTableCell = !!(event.target as Element)?.closest('.md-cell-input');
      if (inTableCell && event.defaultPrevented) return;
      const key = shortcutFromEvent(event);
      const search = (event.target as Element)?.closest('.tree-search:popover-open');
      if (search && key !== shortcutOf('clearDirectorySelection')) return;
      if (event.key === 'Escape') dispatch('escape');
      if (document.querySelector('dialog[open]')) return;
      const ignore = deps.ignoreKeysOn();
      if (event.target === ignore && (event.key === 'Enter' || event.code === 'Space')) return;

      const matching = COMMANDS.filter(command => shortcutOf(command.id) === key && key);
      const state = deps.state();
      const isActual = state.study?.item?.id === state.currentCardId;
      const editable = (event.target as Element)?.closest('input,textarea,[contenteditable="true"]');
      const command = matching.find(candidate => {
        if ((state.mode === 'review' || state.mode === 'system') && directoryCommands.has(candidate.id)) return false;
        if (candidate.id === 'clearDirectorySelection') return !state.soloWindow && !state.browserVisible;
        if (candidate.scope === 'editor')
          return inTableCell ? candidate.id === 'bold' || candidate.id === 'italic' : deps.hasEditorFocus();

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

      if (!event.repeat || !singlePress.has(command.id)) dispatch(command.id);
    },
    true,
  );
}
