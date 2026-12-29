/** 主工作区全局快捷键动作装配。 */
import { isProtectedTodoFolder } from '../../core/default-containers';
import type { HighlightKey, NodeKind, TreeNode } from '../../core/model';
import type { Draft } from '../primitives';
import { ReadingEditor, toggleCellInline, toggleWrap } from '../editor';
import type { Configuration, PreferenceTab } from '../preferences';
import { installShortcuts, type ShortcutCommand, type ShortcutState } from '../preferences';
import type { StudySession } from './session';

type FocusedEditor = { editor: ReadingEditor; section: 'question' | 'answer' };

export type AppShortcutsDeps = {
  state: {
    getState: () => ShortcutState;
    getConfiguration: () => Configuration;
    getCurrentDraft: () => Draft | null;
    getSelectedNode: () => TreeNode | null;
    getDirectoryCollapsed: () => boolean;
    getZone: () => 'review' | 'system' | null;
  };
  ui: {
    directoryPanel: HTMLElement;
    contextMenu: HTMLElement;
    ignoreKeysOn: () => HTMLElement | null;
    focusedEditor: () => FocusedEditor | null;
    focusedTableCell: () => HTMLElement | null;
    commitFocusedTableCell: () => boolean;
    session: StudySession;
  };
  services: {
    enqueue: (task: () => Promise<void>) => Promise<void>;
    undoLatest: () => void;
    redoLatest: () => void;
    cancelReselection: () => void;
    hideStudyMenu: () => void;
    saveAndRefreshCounts: () => Promise<void>;
  };
  cards: {
    createExcerpt: (
      draft: Draft | null,
      section: 'question' | 'answer',
      kind: 'extract' | 'cloze',
      from: number,
      to: number,
      selected?: unknown,
      fromEditor?: boolean,
    ) => Promise<void>;
    createParentAbove: (
      kind: 'topic' | 'cloze' | 'material',
      draft: Draft,
      section: 'question' | 'answer',
      from: number,
      to: number,
      fromShortcut: boolean,
    ) => Promise<void>;
    showRelatedMenu: (
      draft: Draft,
      section: 'question' | 'answer',
      from: number,
      to: number,
      event: MouseEvent,
    ) => void;
    directChildParent: (draft: Draft | null, hasEditorFocus: boolean) => string | null;
    newNode: (
      kind: NodeKind,
      parentId: string,
      content?: unknown,
      anchor?: { from: number; to: number; section: 'question' | 'answer'; revision: number },
    ) => Promise<void>;
    createTopicInDefaultFolder: (content?: unknown) => Promise<void>;
  };
  navigation: {
    toggleDirectory: () => void;
    clearTreeSelection: () => void;
    clearRelationsSelection: () => void;
    navigateBack: () => Promise<void>;
    navigateForward: () => Promise<void>;
    revealInTree: (id: string) => Promise<void>;
    collapseAll: () => Promise<void>;
  };
  actions: {
    showSwitcher: () => void;
    toggleCardTags: () => void;
    renameNode: (node: TreeNode) => void;
    removeNode: (node: TreeNode) => Promise<void>;
    toggleHighlightKey: (key: HighlightKey | 'all') => void;
    openPreferences: (tab: PreferenceTab | 'settings') => Promise<void>;
  };
};

function creationCommands(
  cards: AppShortcutsDeps['cards'],
  focusedEditor: () => FocusedEditor | null,
  getCurrentDraft: () => Draft | null,
) {
  const excerpt = (kind: 'extract' | 'cloze') => {
    const focused = focusedEditor();
    const draft = getCurrentDraft();
    if (!draft) {
      void cards.createExcerpt(null, 'question', kind, 0, 0);
      return;
    }
    const from = focused ? focused.editor.sourcePosition(focused.editor.view.state.selection.main.from) : 0;
    const to = focused ? focused.editor.sourcePosition(focused.editor.view.state.selection.main.to) : 0;
    void cards.createExcerpt(
      draft,
      focused ? focused.section : 'question',
      kind,
      from,
      to,
      focused?.editor.selectedDocument(),
      !!focused,
    );
  };
  const newParent = (kind: 'topic' | 'cloze' | 'material') => {
    const draft = getCurrentDraft();
    if (!draft) return;
    const focused = focusedEditor();
    const from = focused ? focused.editor.sourcePosition(focused.editor.view.state.selection.main.from) : 0;
    const to = focused ? focused.editor.sourcePosition(focused.editor.view.state.selection.main.to) : 0;
    void cards.createParentAbove(kind, draft, focused ? focused.section : 'question', from, to, true);
  };
  return {
    extract: () => excerpt('extract'),
    cloze: () => excerpt('cloze'),
    parentTopic: () => newParent('topic'),
    parentCloze: () => newParent('cloze'),
    parentExtract: () => newParent('material'),
    relatedCard: () => {
      const draft = getCurrentDraft();
      const focused = focusedEditor();
      if (!draft || !focused) return;
      const selection = focused.editor.view.state.selection.main;
      const from = focused.editor.sourcePosition(selection.from);
      const to = focused.editor.sourcePosition(selection.to);
      if (to <= from) return;
      if (!(focused.section === 'answer' ? draft.answer : draft.content).slice(from, to).trim()) return;
      const position =
        focused.editor.view.coordsAtPos(selection.head) ?? focused.editor.view.dom.getBoundingClientRect();
      cards.showRelatedMenu(
        draft,
        focused.section,
        from,
        to,
        new MouseEvent('contextmenu', { clientX: position.left, clientY: position.bottom }),
      );
    },
    blank: () => {
      const focused = focusedEditor();
      const draft = getCurrentDraft();
      const parentId = cards.directChildParent(draft, !!focused);
      const content = focused?.editor.selectedDocument();
      const selection = focused?.editor.view.state.selection.main;
      if (
        focused &&
        draft &&
        parentId === draft.note.id &&
        draft.note.kind !== 'cloze' &&
        selection &&
        selection.from !== selection.to
      ) {
        void cards.newNode('topic', parentId, content, {
          from: focused.editor.sourcePosition(selection.from),
          to: focused.editor.sourcePosition(selection.to),
          section: focused.section,
          revision: draft.note.revision,
        });
      } else if (parentId) {
        void cards.newNode('topic', parentId, content);
      } else {
        void cards.createTopicInDefaultFolder(content);
      }
    },
  };
}

function studyCommands(
  session: Pick<
    StudySession,
    | 'study'
    | 'answerShown'
    | 'grade'
    | 'gradeTree'
    | 'revealAnswer'
    | 'enroll'
    | 'bury'
    | 'toggleRetentionHold'
    | 'pauseReviewToTodo'
  >,
  getCurrentId: () => string | undefined,
  getZone: AppShortcutsDeps['state']['getZone'],
) {
  const grade = (rating: 1 | 2 | 3 | 4) => {
    if (session.answerShown) session.grade({ rating });
  };
  const read = (action: 'read' | 'later' | 'soon' | 'dismiss') => {
    const id = getCurrentId();
    if (id && session.study?.item?.id === id) session.grade({ action });
    else if (id && action !== 'soon' && !getZone()) session.gradeTree(id, action);
  };
  return {
    showAnswer: () => session.revealAnswer(),
    again: () => grade(1),
    hard: () => grade(2),
    good: () => grade(3),
    easy: () => grade(4),
    readDone: () => read('read'),
    readLater: () => read('later'),
    readSoon: () => read('soon'),
    readDismiss: () => read('dismiss'),
    enrollCard: () => {
      if (session.study?.item) session.enroll(session.study.item.id);
    },
    stopCard: () => session.toggleRetentionHold(),
    pauseReview: () => session.pauseReviewToTodo(),
    buryCard: () => session.bury(),
    buryReadingCard: () => session.bury(),
  };
}

function formatSelection(
  kind: 'bold' | 'italic',
  focusedTableCell: () => HTMLElement | null,
  focusedEditor: () => FocusedEditor | null,
) {
  const cell = focusedTableCell();
  if (cell) return toggleCellInline(cell, kind);
  const view = focusedEditor()?.editor.view;
  if (view) toggleWrap(view, kind === 'bold' ? '**' : '*');
}

export function bindAppShortcuts({ state, ui, services, cards, navigation, actions }: AppShortcutsDeps): void {
  const { session, focusedEditor, focusedTableCell } = ui;
  const currentId = () => state.getCurrentDraft()?.note.id;
  const commands: Partial<Record<ShortcutCommand, () => void>> = {
    ...creationCommands(cards, focusedEditor, state.getCurrentDraft),
    ...studyCommands(session, currentId, state.getZone),
    undoReview: services.undoLatest,
    redoLatest: services.redoLatest,
    escape: () => {
      services.cancelReselection();
      ui.contextMenu.hidden = true;
      services.hideStudyMenu();
      session.closeAgainMenu();
    },
    toggleReading: () => void services.enqueue(() => session.toggle('reading')),
    toggleDirectory: navigation.toggleDirectory,
    clearDirectorySelection: () => {
      if (state.getDirectoryCollapsed()) return;
      const popup = ui.directoryPanel.querySelector<HTMLElement>('.tree-popup:popover-open');
      if (popup) {
        popup.hidePopover();
        return;
      }
      if (!ui.contextMenu.hidden) {
        ui.contextMenu.hidden = true;
        return;
      }
      navigation.clearTreeSelection();
      navigation.clearRelationsSelection();
    },
    browse: () =>
      void window.reading
        .openBrowserWindow(undefined, currentId() || null, state.getZone() ?? undefined)
        .catch(() => {}),
    navBack: () => void navigation.navigateBack(),
    navForward: () => void navigation.navigateForward(),
    revealInTree: () => {
      const id = currentId();
      if (id) void services.enqueue(() => navigation.revealInTree(id));
    },
    editCard: () => {
      if (session.study?.item) void services.enqueue(() => session.toggleEditing());
    },
    bold: () => formatSelection('bold', focusedTableCell, focusedEditor),
    italic: () => formatSelection('italic', focusedTableCell, focusedEditor),
    search: actions.showSwitcher,
    cardTags: () => {
      services.hideStudyMenu();
      actions.toggleCardTags();
    },
    save: () => {
      if (ui.commitFocusedTableCell()) void services.enqueue(services.saveAndRefreshCounts);
    },
    rename: () => {
      const node = state.getSelectedNode() || state.getCurrentDraft()?.note;
      if (node && !isProtectedTodoFolder(node)) actions.renameNode(node);
    },
    collapseAll: () => void services.enqueue(navigation.collapseAll),
    deleteCurrentCard: () => {
      const draft = state.getCurrentDraft();
      if (draft) void actions.removeNode(draft.note);
    },
    toggleHighlightAll: () => actions.toggleHighlightKey('all'),
    addReadingPoint: () => focusedEditor()?.editor.addReadingPointAt(),
    toggleHighlightReadingPoint: () => actions.toggleHighlightKey('readingPoint'),
    settings: () => void actions.openPreferences('settings'),
    shortcuts: () => void actions.openPreferences('shortcuts'),
  };
  installShortcuts({
    state: state.getState,
    hasEditorFocus: () => !!focusedEditor(),
    ignoreKeysOn: ui.ignoreKeysOn,
    shortcutOf: id => state.getConfiguration().shortcuts[id],
    dispatch: id => commands[id]?.(),
  });
}
