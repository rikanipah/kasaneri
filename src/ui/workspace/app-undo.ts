/** 工作区正文撤销栈与统一撤销调度。 */
import { t } from '../../core/i18n';
import { cardDocuments } from '../../core/attachment-document';
import type { ActionName, Anchor, Material } from '../../core/model';
import type { CardBrowser } from '../browser';
import {
  type ReadingEditor,
  readingPointsSettingKey,
  normalizeStoredReadingPoints,
  readingPointsForSection,
  serializeReadingPoints,
} from '../editor';
import type { StudySession } from './session';
import type { createUndoStack, TextAnchorEdit, TextPointEdit, UndoEntry } from '../primitives';
import type { Draft } from '../primitives';
import type { WorkspaceEditor } from './workspace-editor';

export interface UndoBridgeDeps {
  services: {
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    request: <T = unknown>(action: ActionName, payload?: unknown) => Promise<T>;
  };
  undoStack: {
    push(entry: UndoEntry): void;
    latest(): UndoEntry | null | undefined;
    nextRedo(): UndoEntry | undefined;
    transfer(entry: UndoEntry, redo: boolean, inverse?: UndoEntry): void;
    dropCard?(cardId: string): number;
    coalesceText(input: Parameters<ReturnType<typeof createUndoStack>['coalesceText']>[0]): boolean;
  };
  editor: {
    workspaceEditor: WorkspaceEditor;
    editorStack: () => HTMLElement;
    focusedEditor: () => { editor: ReadingEditor; section: 'question' | 'answer' } | null;
  };
  views: {
    session: StudySession;
    browser: () => CardBrowser;
    open: (
      id: string,
      source?: Anchor,
      force?: boolean,
      treeScroll?: 'center' | 'preserve' | 'selected',
    ) => Promise<void>;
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

  /** 归零卡片所有算法历史后按卡片整体失效撤销项：清除不可逆，旧撤销不得再写回。 */
  function dropCardUndo(cardId: string): number {
    return deps.undoStack.dropCard?.(cardId) ?? 0;
  }

  function replay(redo: boolean) {
    void deps.enqueue(async () => {
      deps.workspaceEditor.flushEditorChanges();
      const entry = redo ? deps.undoStack.nextRedo() : deps.undoStack.latest();
      if (redo && entry?.text?.id !== deps.workspaceEditor.current?.note.id) return;
      if (!entry) return;
      const workspace = deps.editorStack();
      const focused = deps.focusedEditor(),
        focusId = deps.workspaceEditor.current?.note.id;
      const currentEditors = entry.text?.id === focusId ? deps.workspaceEditor.editors : null;
      const finishTextUndo = entry.text ? deps.workspaceEditor.beginTextUndo(entry.text.id) : undefined;
      if (currentEditors) {
        currentEditors.question.setUndoPending(true);
        currentEditors.answer?.setUndoPending(true);
      } else workspace.inert = true;
      let applied = false;
      try {
        await entry.run(inverse => {
          deps.undoStack.transfer(entry, redo, inverse);
          applied = true;
        });
      } catch (error) {
        // 提交后的界面刷新也可能失败，不能再次移栈并清掉重做记录。
        if (!applied) deps.undoStack.transfer(entry, redo);
        throw error;
      } finally {
        finishTextUndo?.();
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
    points?: TextPointEdit,
  ): void {
    const previous = section === 'answer' ? draft.answer : draft.content;
    const now = Date.now();
    if (
      !typing ||
      !deps.undoStack.coalesceText({ id: draft.note.id, section, previous, value, now, composition, anchors, points })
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
        points,
        typedAt: typing ? now : 0,
      };
      recordUndo(textEntry(text));
    }
  }

  function textEntry(text: NonNullable<UndoEntry['text']>, expectedObjects?: string): UndoEntry {
    return {
      text,
      run: async applied => {
        await deps.save();
        const note = await deps.request<Material | null>('get', { id: text.id });
        const key = text.section === 'answer' ? 'answer' : 'content';
        const browser = deps.browser();
        if (!note || note[key] !== text.after || browser.hasUnsavedEdit(note.id, note.content, note.answer))
          throw Error(t('正文已变化，无法撤销这次编辑。'));
        const current = cardDocuments(note.content, note.answer, note.documents);
        if (expectedObjects !== undefined && JSON.stringify(current[key].objects) !== expectedObjects)
          throw Error(t('正文已变化，无法撤销这次编辑。'));
        const documents = { ...current, [key]: text.beforeDocument };
        // 只恢复被编辑区，先核对当前点位，再由 Worker 在同一事务内二次校验。
        const raw = (await deps.request('settingGet', { key: readingPointsSettingKey(note.id) })) ?? null;
        const stored = normalizeStoredReadingPoints(raw);
        const expected = text.points?.after ?? [];
        const restored = text.points?.before ?? [];
        if (JSON.stringify(readingPointsForSection(stored, text.section)) !== JSON.stringify(expected))
          throw Error(t('正文已变化，无法撤销这次编辑。'));
        const preserve = restored === expected || (!restored.length && !expected.length);
        const value = serializeReadingPoints([
          ...stored.filter(p => p.section !== text.section),
          ...restored.map(p => ({ ...p, section: text.section })),
        ]);
        if (!preserve && value.length !== stored.length - expected.length + restored.length)
          throw Error(t('正文已变化，无法撤销这次编辑。'));
        const { revision } = await deps.request<{ revision: number }>('save', {
          id: note.id,
          revision: note.revision,
          content: documents.content.text,
          answer: documents.answer.text,
          documents,
          readingPointChange: { before: raw, revision: note.revision, value, preserve },
          anchors: text.anchors.map(anchor => ({ ...anchor, section: text.section })),
        });
        // 只在事务成功后生成逆向记录，保留附件文档并对调锚点与阅读点的校验方向。
        applied(
          textEntry(
            {
              ...text,
              typedAt: 0,
              before: text.after,
              after: text.before,
              beforeDocument: current[key],
              points: text.points && { before: text.points.after, after: text.points.before },
              anchors: text.anchors.map(a => ({ ...a, ranges: a.expected, expected: a.ranges })),
            },
            JSON.stringify(text.beforeDocument.objects),
          ),
        );
        const editor = deps.workspaceEditor.editors?.[text.section];
        if (deps.workspaceEditor.current?.note.id === note.id && editor) {
          const content = key === 'content' ? text.before : note.content,
            answer = key === 'answer' ? text.before : note.answer;
          deps.workspaceEditor.current.note = { ...note, revision, content, answer, documents };
          deps.workspaceEditor.current.content = deps.workspaceEditor.current.savedContent = content;
          deps.workspaceEditor.current.answer = deps.workspaceEditor.current.savedAnswer = answer;
          deps.workspaceEditor.current.documents = documents;
          editor.restoreDocument(text.beforeDocument, undefined, text.points?.before);
          const saved = preserve
            ? raw
            : raw && typeof raw === 'object' && !Array.isArray(raw)
              ? { ...raw, points: value }
              : value;
          deps.workspaceEditor.acceptUndoPoints(deps.workspaceEditor.current, saved);
          await deps.refreshAnchors();
          deps.session.applyPresentation();
        } else {
          deps.workspaceEditor.forgetDraft(note.id);
          if (deps.workspaceEditor.current?.note.id === note.id) await deps.open(note.id, undefined, true, 'preserve');
        }
        await browser.reloadEdit(note.id);
        if (browser.visible) void browser.refresh();
        await deps.refreshCounts();
      },
    };
  }

  return {
    recordUndo,
    undoLatest: () => replay(false),
    redoLatest: () => replay(true),
    recordTextChange,
    dropCardUndo,
  };
}
