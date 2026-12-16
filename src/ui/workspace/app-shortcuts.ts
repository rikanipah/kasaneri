/** 主工作区全局快捷键动作装配。 */
import type { HighlightKey, NodeKind, TreeNode } from '../../core/model';
import type { CommandId } from '../../core/settings';
import type { Draft } from '../primitives';
import { ReadingEditor, toggleCellInline, toggleWrap } from '../editor';
import type { Configuration, PreferenceTab } from '../preferences';
import { installShortcuts, type ShortcutState } from '../preferences';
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

export function bindAppShortcuts(groupedDeps: AppShortcutsDeps): void {
  const deps = {
    ...groupedDeps.state,
    ...groupedDeps.ui,
    ...groupedDeps.services,
    ...groupedDeps.cards,
    ...groupedDeps.navigation,
    ...groupedDeps.actions,
  };
  const { session } = deps;
  installShortcuts({
    state: deps.getState,
    focusedEditor: deps.focusedEditor,
    ignoreKeysOn: deps.ignoreKeysOn,
    actions: {
      undoLatest: deps.undoLatest,
      redoLatest: deps.redoLatest,
      undoShortcut: () => deps.getConfiguration().shortcuts.undoReview,
      shortcutOf: (id: CommandId) => deps.getConfiguration().shortcuts[id],
      escape: () => {
        deps.cancelReselection();
        deps.contextMenu.hidden = true;
        deps.hideStudyMenu();
        session.closeAgainMenu();
      },
      excerpt: kind => {
        const focused = deps.focusedEditor();
        const draft = deps.getCurrentDraft();
        if (!draft) {
          void deps.createExcerpt(null, 'question', kind, 0, 0);
          return;
        }
        const from = focused ? focused.editor.sourcePosition(focused.editor.view.state.selection.main.from) : 0;
        const to = focused ? focused.editor.sourcePosition(focused.editor.view.state.selection.main.to) : 0;
        void deps.createExcerpt(
          draft,
          focused ? focused.section : 'question',
          kind,
          from,
          to,
          focused?.editor.selectedDocument(),
          !!focused,
        );
      },
      newParent: kind => {
        const draft = deps.getCurrentDraft();
        if (!draft) return;
        const focused = deps.focusedEditor();
        const from = focused ? focused.editor.sourcePosition(focused.editor.view.state.selection.main.from) : 0;
        const to = focused ? focused.editor.sourcePosition(focused.editor.view.state.selection.main.to) : 0;
        void deps.createParentAbove(kind, draft, focused ? focused.section : 'question', from, to, true);
      },
      relatedCard: () => {
        const draft = deps.getCurrentDraft();
        const focused = deps.focusedEditor();
        if (!draft || !focused) return;
        const selection = focused.editor.view.state.selection.main;
        const from = focused.editor.sourcePosition(selection.from);
        const to = focused.editor.sourcePosition(selection.to);
        if (to <= from) return;
        if (!(focused.section === 'answer' ? draft.answer : draft.content).slice(from, to).trim()) return;
        const position =
          focused.editor.view.coordsAtPos(selection.head) ?? focused.editor.view.dom.getBoundingClientRect();
        deps.showRelatedMenu(
          draft,
          focused.section,
          from,
          to,
          new MouseEvent('contextmenu', { clientX: position.left, clientY: position.bottom }),
        );
      },
      toggleReading: () => void deps.enqueue(() => session.toggle('reading')),
      toggleDirectory: deps.toggleDirectory,
      clearTreeSelection: () => {
        if (deps.getDirectoryCollapsed()) return;
        const popup = deps.directoryPanel.querySelector<HTMLElement>('.tree-popup:popover-open');
        if (popup) {
          popup.hidePopover();
          return;
        }
        if (!deps.contextMenu.hidden) {
          deps.contextMenu.hidden = true;
          return;
        }
        deps.clearTreeSelection();
        deps.clearRelationsSelection();
      },
      browse: () =>
        void window.reading
          .openBrowserWindow(undefined, deps.getCurrentDraft()?.note.id || null, deps.getZone() ?? undefined)
          .catch(() => {}),
      showAnswer: () => session.revealAnswer(),
      grade: rating => {
        if (session.answerShown) session.grade({ rating });
      },
      read: action => {
        const id = deps.getCurrentDraft()?.note.id;
        if (id && session.study?.item?.id === id) session.grade({ action });
        else if (id && action !== 'soon' && !deps.getZone()) session.gradeTree(id, action);
      },
      enroll: () => {
        if (session.study?.item) session.enroll(session.study.item.id);
      },
      blank: () => {
        const focused = deps.focusedEditor();
        const draft = deps.getCurrentDraft();
        const parentId = deps.directChildParent(draft, !!focused);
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
          void deps.newNode('topic', parentId, content, {
            from: focused.editor.sourcePosition(selection.from),
            to: focused.editor.sourcePosition(selection.to),
            section: focused.section,
            revision: draft.note.revision,
          });
        } else if (parentId) {
          void deps.newNode('topic', parentId, content);
        } else {
          void deps.createTopicInDefaultFolder(content);
        }
      },
      navBack: () => void deps.navigateBack(),
      navForward: () => void deps.navigateForward(),
      stopCard: () => session.pauseCard(),
      pauseReview: () => session.pauseReview(),
      bury: () => session.bury(),
      revealInTree: () => {
        const id = deps.getCurrentDraft()?.note.id;
        if (id) void deps.enqueue(() => deps.revealInTree(id));
      },
      editCard: () => {
        if (session.study?.item) void deps.enqueue(() => session.toggleEditing());
      },
      wrap: kind => {
        const cell = deps.focusedTableCell();
        if (cell) {
          toggleCellInline(cell, kind);
          return;
        }
        const view = deps.focusedEditor()?.editor.view;
        if (view) toggleWrap(view, kind === 'bold' ? '**' : '*');
      },
      search: deps.showSwitcher,
      cardTags: () => {
        deps.hideStudyMenu();
        deps.toggleCardTags();
      },
      save: () => {
        if (!deps.commitFocusedTableCell()) return;
        void deps.enqueue(deps.saveAndRefreshCounts);
      },
      rename: () => {
        const node = deps.getSelectedNode() || deps.getCurrentDraft()?.note;
        if (node) deps.renameNode(node);
      },
      collapseAll: () => void deps.enqueue(deps.collapseAll),
      deleteCurrentCard: () => {
        const draft = deps.getCurrentDraft();
        if (draft) void deps.removeNode(draft.note);
      },
      toggleHighlightAll: () => deps.toggleHighlightKey('all'),
      addReadingPoint: () => {
        const focused = deps.focusedEditor();
        if (focused) focused.editor.addReadingPointAt();
      },
      toggleHighlightReadingPoint: () => deps.toggleHighlightKey('readingPoint'),
      preferences: tab => void deps.openPreferences(tab),
    },
  });
}
