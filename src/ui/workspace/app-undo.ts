/** 工作区正文撤销栈与统一撤销调度。 */
import { t } from '../../core/i18n';
import { cardDocuments } from '../../core/attachment-document';
import type { ActionName, Material } from '../../core/model';
import type { CardBrowser } from '../browser';
import type { ReadingEditor } from '../editor';
import type { StudySession } from './session';
import type { TextAnchorEdit, UndoEntry } from '../primitives';
import type { Draft } from '../primitives';
import type { WorkspaceEditor } from './workspace-editor';

export interface UndoBridgeDeps {
  services: {
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    request: <T = unknown>(action: ActionName, payload?: any) => Promise<T>;
  };
  undoStack: {
    push(entry: UndoEntry): void;
    latest(): UndoEntry | null | undefined;
    remove(entry: UndoEntry): void;
    coalesceText(input: any): boolean;
  };
  editor: {
    workspaceEditor: WorkspaceEditor;
    editorStack: () => HTMLElement;
    focusedEditor: () => { editor: ReadingEditor; section: 'question' | 'answer' } | null;
  };
  views: {
    session: StudySession;
    browser: () => CardBrowser;
    open: (id: string, source?: any, force?: boolean, treeScroll?: 'center' | 'preserve' | 'selected') => Promise<void>;
  };
  refresh: {
    anchors: () => Promise<void>;
    counts: () => Promise<void>;
  };
}

export function createUndoBridge(groupedDeps: UndoBridgeDeps) {
  const deps = {
    ...groupedDeps.services,
    undoStack: groupedDeps.undoStack,
    ...groupedDeps.editor,
    ...groupedDeps.views,
    refreshAnchors: groupedDeps.refresh.anchors,
    refreshCounts: groupedDeps.refresh.counts,
  };
  const recordUndo = (entry: UndoEntry) => deps.undoStack.push(entry);

  function undoLatest() {
    void deps.enqueue(async () => {
      const entry = deps.undoStack.latest();
      if (!entry) return;
      const workspace = deps.editorStack();
      const focused = deps.focusedEditor(),
        focusId = deps.workspaceEditor.current?.note.id;
      const currentEditors = entry.text?.id === focusId ? deps.workspaceEditor.editors : null;
      if (currentEditors) {
        currentEditors.question.setUndoPending(true);
        currentEditors.answer?.setUndoPending(true);
      } else workspace.inert = true;
      try {
        await entry.run(() => deps.undoStack.remove(entry));
      } catch (error) {
        deps.undoStack.remove(entry);
        throw error;
      } finally {
        if (currentEditors) {
          currentEditors.question.setUndoPending(false);
          currentEditors.answer?.setUndoPending(false);
        } else workspace.inert = false;
        if (
          focused &&
          focusId === deps.workspaceEditor.current?.note.id &&
          currentEditors !== deps.workspaceEditor.editors
        ) {
          deps.workspaceEditor.editors?.[focused.section]?.view.focus();
        }
        deps.session.renderControls();
      }
    });
  }

  function recordTextChange(
    draft: Draft,
    section: 'question' | 'answer',
    value: string,
    typing: boolean,
    composition?: string,
    anchors: TextAnchorEdit[] = [],
  ): void {
    const previous = section === 'answer' ? draft.answer : draft.content;
    const now = Date.now();
    if (
      !typing ||
      !deps.undoStack.coalesceText({ id: draft.note.id, section, previous, value, now, composition, anchors })
    ) {
      const beforeDocument = section === 'answer' ? draft.documents.answer : draft.documents.content;
      const text = {
        id: draft.note.id,
        section,
        before: previous,
        beforeDocument,
        after: value,
        composition,
        anchors,
        typedAt: typing ? now : 0,
      };
      recordUndo({
        text,
        run: async applied => {
          await deps.save();
          const note = await deps.request<Material | null>('get', { id: text.id });
          const key = text.section === 'answer' ? 'answer' : 'content';
          const browser = deps.browser();
          if (!note || note[key] !== text.after || browser.hasUnsavedEdit(note.id, note.content, note.answer))
            throw Error(t('正文已变化，无法撤销这次编辑。'));
          const documents = { ...cardDocuments(note.content, note.answer, note.documents), [key]: text.beforeDocument };
          const { revision } = await deps.request<{ revision: number }>('save', {
            id: note.id,
            revision: note.revision,
            content: documents.content.text,
            answer: documents.answer.text,
            documents,
            anchors: text.anchors.map(anchor => ({ ...anchor, section: text.section })),
          });
          applied();
          const editor = deps.workspaceEditor.editors?.[text.section];
          if (deps.workspaceEditor.current?.note.id === note.id && editor) {
            const content = key === 'content' ? text.before : note.content,
              answer = key === 'answer' ? text.before : note.answer;
            deps.workspaceEditor.current.note = { ...note, revision, content, answer, documents };
            deps.workspaceEditor.current.content = deps.workspaceEditor.current.savedContent = content;
            deps.workspaceEditor.current.answer = deps.workspaceEditor.current.savedAnswer = answer;
            deps.workspaceEditor.current.documents = documents;
            editor.restoreDocument(text.beforeDocument);
            await deps.refreshAnchors();
            deps.session.applyPresentation();
          } else {
            deps.workspaceEditor.forgetDraft(note.id);
            if (deps.workspaceEditor.current?.note.id === note.id)
              await deps.open(note.id, undefined, true, 'preserve');
          }
          await browser.reloadEdit(note.id);
          if (browser.visible) void browser.refresh();
          await deps.refreshCounts();
        },
      });
    }
  }

  return { recordUndo, undoLatest, recordTextChange };
}
