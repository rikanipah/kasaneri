/** 协调工作区编辑草稿、自动保存与编辑器生命周期。 */
import { type AttachmentDocument, cardDocuments } from '../../core/attachment-document';
import { type PointSaveRequest, ReadingPointSaves } from './reading-point-saves';
import { t } from '../../core/i18n';
import type { HighlightVisibility, OpenedCard } from '../../core/model';
import {
  type AttachmentTarget,
  type EditorMode,
  type EditorOptions,
  hasPendingEditorInput,
  holdEditorWrites,
  type ReadingPointMark,
  type StoredReadingPoint,
  readingPointsForSection,
  ReadingEditor,
} from '../editor';
import { normalizeHighlightVisibility } from '../../core/settings';
import type { TextAnchorEdit, TextPointEdit } from '../primitives';
import { type Draft, isDirty, type Presentation } from '../primitives';

type Section = EditorOptions['section'];
type MountedEditors = { question: ReadingEditor; answer?: ReadingEditor };
type DraftWrites = {
  request: PointSaveRequest;
  onSaved: () => void;
  onAutosave: () => void;
  onChange: (
    draft: Draft,
    section: Section,
    value: string,
    typing: boolean,
    composition?: string,
    anchors?: TextAnchorEdit[],
    points?: TextPointEdit,
  ) => void;
};
type WorkspaceEditorDeps = {
  drafts: DraftWrites;
  view: Pick<EditorOptions, 'onError'> & {
    onLeaveCard: (id: string, position: number) => void;
    writeSplit: (payload: { key: `cardSplit:${string}`; value: number }) => Promise<unknown>;
  };
  outline: Pick<EditorOptions, 'onAddReadingPoint'> & { refresh: () => void };
  navigation: Pick<EditorOptions, 'onNavigate' | 'onNavigateChoice'>;
  selection: Pick<EditorOptions, 'onAnchorContext' | 'onSelectionContext' | 'onSelectionDrag'>;
  attachments: Pick<EditorOptions, 'onInsertMenu' | 'onAttachments'> & {
    onImageContext: (draft: Draft, section: Section, event: MouseEvent, image: AttachmentTarget) => void;
  };
};
type MountOptions = {
  mode: EditorMode;
  audioAutoplay: boolean;
  presentation: (draft: Draft) => Presentation;
  effectiveHighlights?: (raw: HighlightVisibility) => HighlightVisibility;
  readingPoints?: readonly StoredReadingPoint[];
};

export class WorkspaceEditor {
  private readonly drafts = new Map<string, Draft>();
  private readonly moving = new Set<string>();
  private readonly undoingText = new Set<string>();
  private activeDraft: Draft | null = null;
  private activeEditors: MountedEditors | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly deps: WorkspaceEditorDeps,
  ) {}

  get current() {
    return this.activeDraft;
  }
  get editors() {
    return this.activeEditors;
  }
  getDraft(id: string) {
    return this.drafts.get(id);
  }
  forgetDraft(id: string) {
    this.drafts.delete(id);
  }

  clear(): void {
    this.recordLeavePosition();
    this.disposeEditors();
    this.activeDraft = null;
  }

  /** 当前卡片阅读视图位置（顶行优先，其次焦点选区），用于切走前记录与待办续读。 */
  readingPosition(): number {
    const editor = this.activeEditors?.question;
    if (!editor) return 0;
    const view = editor.view;
    try {
      const block = view.lineBlockAtHeight(0);
      if (view.scrollDOM.scrollTop > 0 && block.from > 0) return editor.sourcePosition(block.from);
      if (block.from > 0 && !view.hasFocus) return editor.sourcePosition(block.from);
    } catch {}
    if (view.hasFocus) return editor.sourcePosition(view.state.selection.main.head);
    try {
      const block = view.lineBlockAtHeight(0);
      if (block.from > 0) return editor.sourcePosition(block.from);
    } catch {}
    return 0;
  }

  /** 把当前卡片最近的视图位置交由外层持久化（重复调用幂等）。 */
  recordLeavePosition(): void {
    const id = this.activeDraft?.note.id;
    if (!id || !this.activeEditors) return;
    this.deps.view.onLeaveCard(id, this.readingPosition());
  }

  /** 汇总当前卡片题面与答案编辑区的全部阅读点。 */
  collectReadingPoints(): StoredReadingPoint[] {
    const result: StoredReadingPoint[] = [];
    for (const section of ['question', 'answer'] as const) {
      const editor = this.activeEditors?.[section];
      if (!editor) continue;
      for (const point of editor.listReadingPoints()) result.push({ ...point, section });
    }
    return result;
  }

  private readingPointsFor(section: 'question' | 'answer', points?: readonly StoredReadingPoint[]): ReadingPointMark[] {
    return readingPointsForSection(points ?? [], section);
  }

  private saving?: Promise<void>;
  private readonly pointSaves = new ReadingPointSaves();
  private failedSaves = 0;

  get saveFailures() {
    return this.failedSaves;
  }

  private hasUnflushedEditorInput(): boolean {
    return Boolean(this.editors?.question.hasPendingChange || this.editors?.answer?.hasPendingChange);
  }

  get hasPendingCurrentEdits(): boolean {
    return this.hasUnflushedEditorInput() || Boolean(this.current && this.pointSaves.hasPendingWrite(this.current));
  }

  get hasPendingEdits() {
    if (this.saving || this.hasPendingCurrentEdits) return true;
    for (const draft of this.drafts.values()) if (this.pointSaves.hasPendingWrite(draft)) return true;
    return false;
  }

  flushEditorChanges(): void {
    this.editors?.question.flushPendingChange();
    this.editors?.answer?.flushPendingChange();
  }

  acceptUndoPoints(draft: Draft, raw: unknown) {
    this.pointSaves.acceptBaseline(draft, raw);
  }

  beginTextUndo(id: string): () => void {
    if (this.moving.has(id)) throw Error(t('剪切导出') + ' · ' + t('正在处理…'));
    this.undoingText.add(id);
    return () => this.undoingText.delete(id);
  }

  lockCardMove(ids: string[], commitFocusedTableCell: () => void) {
    const cards = new Set(ids);
    if (ids.some(id => this.moving.has(id) || this.undoingText.has(id))) return;
    const current = this.current;
    const mounted = current && cards.has(current.note.id) ? this.editors : null;
    if (
      [mounted?.question, mounted?.answer].some(
        editor => editor && (editor.view.composing || hasPendingEditorInput(editor.view)),
      )
    )
      return;

    const unlockEditors: Array<() => void> = [];
    const release = () => {
      for (const id of cards) this.moving.delete(id);
      for (const unlock of unlockEditors) {
        try {
          unlock();
        } catch {
          // 即使视图已重新装载，本次保留的其余编辑器也需要恢复交互。
        }
      }
    };
    for (const id of cards) this.moving.add(id);
    try {
      if (mounted) {
        commitFocusedTableCell();
        unlockEditors.push(holdEditorWrites(mounted.question.view));
        if (mounted.answer) unlockEditors.push(holdEditorWrites(mounted.answer.view));
      }
    } catch (error) {
      release();
      throw error;
    }
    return {
      release,
      save: async () => {
        const relevant = () => this.current && cards.has(this.current.note.id);
        if (relevant()) await this.save();
        // 不猜测未挂载脏草稿的锚点；任何选中卡尚未安全保存都不允许移除。
        return (
          !(relevant() && this.hasPendingCurrentEdits) &&
          ids.every(id => {
            const draft = this.drafts.get(id);
            return !draft || !this.pointSaves.hasPendingWrite(draft);
          })
        );
      },
    };
  }

  save = async (): Promise<void> => {
    // 菜单和自动保存可能同时到达；同一份草稿不能并发提交相同修订号。
    while (this.saving) await this.saving;
    this.flushEditorChanges();
    clearTimeout(this.timer);
    const draft = this.current;
    if (!draft || !this.pointSaves.hasPendingWrite(draft)) return;
    this.saving = this.pointSaves.persist(
      draft,
      () => this.activeEditors,
      this.deps.drafts.request,
      () => {
        this.flushEditorChanges();
        clearTimeout(this.timer);
      },
      this.deps.drafts.onSaved,
    );
    try {
      await this.saving;
    } catch (error) {
      this.failedSaves++;
      if (!isDirty(draft)) throw error;
      const detail = (error instanceof Error ? error.message : String(error)).replace(
        /^Error invoking remote method 'reading:request': (?:Error: )?/,
        '',
      );
      throw new Error(t('卡片未能保存。请保留当前窗口，处理后重试。') + '\n' + detail, { cause: error });
    } finally {
      this.saving = undefined;
    }
  };

  private change(
    draft: Draft,
    section: Section,
    value: string,
    typing: boolean,
    document: AttachmentDocument,
    composition?: string,
    anchors?: TextAnchorEdit[],
    points?: TextPointEdit,
  ): void {
    this.deps.drafts.onChange(draft, section, value, typing, composition, anchors, points);
    if (section === 'answer') {
      draft.answer = value;
      draft.documents = { ...draft.documents, answer: document };
    } else {
      draft.content = value;
      draft.documents = { ...draft.documents, content: document };
    }
    clearTimeout(this.timer);
    const delayMs = draft.documents.content.text.length + draft.documents.answer.text.length > 2_000_000 ? 1500 : 350;
    this.timer = setTimeout(this.deps.drafts.onAutosave, delayMs);
  }

  mount(opened: OpenedCard, options: MountOptions) {
    const note = opened.note;
    const { id } = note;
    if (this.moving.has(id)) throw Error(t('剪切导出') + ' · ' + t('正在处理…'));
    this.recordLeavePosition();
    const stored = this.drafts.get(id);
    const sameRevision = Boolean(stored && stored.note.revision === note.revision);
    const draft: Draft = sameRevision
      ? { ...stored!, note }
      : {
          note,
          content: note.content,
          answer: note.answer,
          savedContent: note.content,
          savedAnswer: note.answer,
          documents: cardDocuments(note.content, note.answer, note.documents),
        };
    const pendingPoints = sameRevision ? this.pointSaves.transferPending(stored, draft) : undefined;
    if (stored === this.current && sameRevision && this.editors) {
      draft.questionState = this.editors.question.snapshot();
      draft.answerState = this.editors.answer?.snapshot();
    }
    const anchors = (opened.anchors ?? []).map(entry => entry.anchor);
    const nextHighlights: HighlightVisibility = normalizeHighlightVisibility(opened.highlights);
    const storedPoints = pendingPoints ?? options.readingPoints ?? [];
    const splitValue = Number(opened.cardSplit) || 50;
    const presentation = options.presentation(draft);
    const stage = document.createElement('div');
    stage.className = 'workspace-stage';
    const prepared: ReadingEditor[] = [];
    const make = (host: HTMLElement, section: 'question' | 'answer') => {
      const editor = new ReadingEditor(host, {
        tableLayoutScope: note.id + '.' + section,
        value: section === 'answer' ? draft.answer : draft.content,
        document: section === 'answer' ? draft.documents.answer : draft.documents.content,
        label: note.kind === 'cloze' ? (section === 'answer' ? t('答案区') : t('编辑区')) : t('笔记正文'),
        section,
        anchors,
        highlights: options.effectiveHighlights ? options.effectiveHighlights(nextHighlights) : nextHighlights,
        readingPoints: this.readingPointsFor(section, storedPoints),
        onReadingPointsChanged: () => {
          if (this.activeDraft === draft && this.activeEditors) {
            const points = this.collectReadingPoints();
            this.pointSaves.pending.set(draft, points);
            this.deps.outline.refresh();
            // 等编辑器完成本次事务，正文与点位共用同一保存队列。
            queueMicrotask(() => {
              if (this.activeDraft === draft && this.pointSaves.pending.get(draft) === points && !isDirty(draft))
                this.deps.drafts.onAutosave();
            });
          }
        },
        textOnlyCursor: note.kind === 'cloze',
        readOnly: presentation.readOnly,
        mode: options.mode,
        audioAutoplay: options.audioAutoplay,
        snapshot: section === 'answer' ? draft.answerState : draft.questionState,
        onStructureChange: this.deps.outline.refresh,
        beforeChange: () => {
          // 题面/答案共用撤销栈；切换编辑区域时先派发另一侧较早的输入。
          if (this.activeDraft === draft) {
            this.editors?.[section === 'answer' ? 'question' : 'answer']?.flushPendingChange();
          }
        },
        onChange: (value, typing, document, composition, anchors, points) =>
          this.change(draft, section, value, typing, document, composition, anchors, points),
        onNavigate: this.deps.navigation.onNavigate,
        onNavigateChoice: this.deps.navigation.onNavigateChoice,
        onInsertMenu: this.deps.attachments.onInsertMenu,
        onAddReadingPoint: this.deps.outline.onAddReadingPoint,
        onAnchorContext: this.deps.selection.onAnchorContext,
        onSelectionContext: this.deps.selection.onSelectionContext,
        onSelectionDrag: this.deps.selection.onSelectionDrag,
        onImageContext: (event, image) => this.deps.attachments.onImageContext(draft, section, event, image),
        onAttachments: this.deps.attachments.onAttachments,
        onError: this.deps.view.onError,
      });
      prepared.push(editor);
      return editor;
    };
    let nextEditors: MountedEditors;
    this.host.append(stage);
    try {
      if (note.kind === 'cloze') {
        const previewHidden = presentation.hideAnswer;

        const storedRatio = splitValue;
        const card = document.createElement('div');
        card.className = 'test-card';
        card.classList.toggle('answer-collapsed', previewHidden);
        card.classList.toggle('is-mask-covered', presentation.coverMask);
        stage.append(card);

        let ratio = storedRatio;
        const applySplit = () => {
          ratio = Math.max(15, Math.min(85, ratio));
          card.style.gridTemplateRows = `minmax(0,${ratio}fr) var(--split-size) minmax(0,${100 - ratio}fr)`;
          rule.setAttribute('aria-valuenow', String(Math.round(ratio)));
        };
        const storeSplit = () => void this.deps.view.writeSplit({ key: `cardSplit:${note.id}`, value: ratio });
        const pane = (section: 'question' | 'answer') => {
          const area = document.createElement('section');
          area.className = 'card-pane ' + section;
          if (section === 'answer') area.dataset.answerHint = t('点击「显示答案」或按空格后显示');
          const host = document.createElement('div');
          host.className = 'card-editor';

          if (section === 'answer' && previewHidden) {
            area.classList.add('is-answer-hidden');
            host.inert = true;
            host.setAttribute('aria-hidden', 'true');
          }
          area.append(host);
          card.append(area);
          return make(host, section);
        };
        const question = pane('question');
        const rule = document.createElement('div');
        rule.className = 'card-rule';
        rule.tabIndex = 0;
        rule.setAttribute('role', 'separator');
        rule.setAttribute('aria-orientation', 'horizontal');
        rule.setAttribute('aria-label', t('拖动调整检测内容和答案的高度'));
        rule.setAttribute('aria-valuemin', '15');
        rule.setAttribute('aria-valuemax', '85');
        rule.onpointerdown = event => {
          if (event.button !== 0) return;
          event.preventDefault();
          rule.setPointerCapture(event.pointerId);
          rule.classList.add('is-dragging');
          rule.onpointermove = move => {
            const bounds = card.getBoundingClientRect();
            ratio = ((move.clientY - bounds.top) / bounds.height) * 100;
            applySplit();
          };
          const finish = () => {
            rule.onpointermove = null;
            rule.onpointerup = null;
            rule.onpointercancel = null;
            rule.classList.remove('is-dragging');
            storeSplit();
          };
          rule.onpointerup = finish;
          rule.onpointercancel = finish;
        };
        rule.onkeydown = event => {
          if (!['ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return;
          event.preventDefault();
          ratio = event.key === 'Home' ? 65 : ratio + (event.key === 'ArrowUp' ? -5 : 5);
          applySplit();
          storeSplit();
        };
        rule.ondblclick = () => {
          ratio = 65;
          applySplit();
          storeSplit();
        };
        card.append(rule);
        applySplit();
        const answer = pane('answer');
        nextEditors = { question, answer };
      } else {
        const host = document.createElement('div');
        host.className = 'material-editor';
        stage.append(host);
        if (draft.answer.trim()) {
          host.classList.add('has-extra-answer');
          const q = document.createElement('div'),
            a = document.createElement('div'),
            rule = document.createElement('hr');
          rule.className = 'material-extra-rule';
          a.className = 'material-extra-answer';
          host.append(q, rule, a);
          nextEditors = { question: make(q, 'question'), answer: make(a, 'answer') };
        } else nextEditors = { question: make(host, 'question') };
      }
    } catch (error) {
      for (const editor of prepared) editor.destroy();
      stage.remove();
      throw error;
    }

    this.disposeEditors();
    this.activeDraft = draft;
    this.pointSaves.baseline.set(draft, opened.readingPoints ?? null);
    this.activeEditors = nextEditors;
    this.drafts.delete(id);
    this.drafts.set(id, draft);
    this.pruneDrafts();
    for (const child of [...this.host.children]) if (child !== stage) child.remove();
    stage.classList.add('is-committed');
    return { anchors, highlights: nextHighlights };
  }

  private disposeEditors(): void {
    if (this.activeDraft && this.activeEditors) {
      this.activeDraft.questionState = this.activeEditors.question.snapshot();
      this.activeDraft.answerState = this.activeEditors.answer?.snapshot();
      this.activeEditors.question.destroy();
      this.activeEditors.answer?.destroy();
    }
    this.activeEditors = null;
  }
  private pruneDrafts(): void {
    while (this.drafts.size > 12) {
      const entry = [...this.drafts.keys()].find(id => id !== this.activeDraft?.note.id);
      if (!entry) break;
      this.drafts.delete(entry);
    }
  }
}
