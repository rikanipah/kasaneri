/** 协调工作区编辑草稿、自动保存与编辑器生命周期。 */
import { cardDocuments, type AttachmentDocument } from '../../core/attachment-document';
import { t } from '../../core/i18n';
import type { HighlightVisibility, OpenedCard, ReadingBridge } from '../../core/model';
import { isDirty, type Presentation } from '../primitives';
import { type Draft } from '../primitives';
import { ReadingEditor, type EditorOptions, type EditorMode, type AttachmentTarget } from '../editor';
import type { TextAnchorEdit } from '../primitives';

type Section = EditorOptions['section'];
type MountedEditors = { question: ReadingEditor; answer?: ReadingEditor };
type WorkspaceEditorDeps = Pick<
  EditorOptions,
  | 'onNavigate'
  | 'onNavigateChoice'
  | 'onAnchorContext'
  | 'onSelectionContext'
  | 'onSelectionDrag'
  | 'onInsertMenu'
  | 'onAttachments'
  | 'onError'
> & {
  request: ReadingBridge['request'];
  onSaved: () => void;
  onStructureChange: () => void;
  onAutosave: () => void;
  onChange: (
    draft: Draft,
    section: Section,
    value: string,
    typing: boolean,
    composition?: string,
    anchors?: TextAnchorEdit[],
  ) => void;
  onImageContext: (draft: Draft, section: Section, event: MouseEvent, image: AttachmentTarget) => void;
};
type MountOptions = {
  mode: EditorMode;
  audioAutoplay: boolean;
  presentation: (draft: Draft) => Presentation;
  effectiveHighlights?: (raw: HighlightVisibility) => HighlightVisibility;
};

export class WorkspaceEditor {
  private readonly drafts = new Map<string, Draft>();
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
    this.disposeEditors();
    this.activeDraft = null;
  }

  save = async (): Promise<void> => {
    clearTimeout(this.timer);
    const draft = this.current;
    if (!draft) return;
    let saved = false;
    while (isDirty(draft)) {
      const { content, answer, documents } = draft;

      const anchors = [
        ...(this.activeEditors?.question.anchorRangesForSave() ?? []),
        ...(this.activeEditors?.answer?.anchorRangesForSave() ?? []),
      ];
      const result = await this.deps.request<{ revision: number }>('save', {
        id: draft.note.id,
        revision: draft.note.revision,
        content: documents.content.text,
        answer: documents.answer.text,
        documents,
        ...(anchors.length ? { anchors } : {}),
      });
      draft.note.revision = result.revision;
      draft.note.content = content;
      draft.note.answer = answer;
      draft.note.documents = documents;
      draft.savedContent = content;
      draft.savedAnswer = answer;
      saved = true;
    }

    if (saved) this.deps.onSaved();
  };

  private change(
    draft: Draft,
    section: Section,
    value: string,
    typing: boolean,
    document: AttachmentDocument,
    composition?: string,
    anchors?: TextAnchorEdit[],
  ): void {
    this.deps.onChange(draft, section, value, typing, composition, anchors);
    if (section === 'answer') {
      draft.answer = value;
      draft.documents = { ...draft.documents, answer: document };
    } else {
      draft.content = value;
      draft.documents = { ...draft.documents, content: document };
    }
    clearTimeout(this.timer);
    const delayMs = draft.documents.content.text.length + draft.documents.answer.text.length > 2_000_000 ? 1500 : 350;
    this.timer = setTimeout(this.deps.onAutosave, delayMs);
  }

  mount(opened: OpenedCard, options: MountOptions) {
    const note = opened.note;
    const { id } = note;
    const stored = this.drafts.get(id);
    const draft: Draft =
      stored && stored.note.revision === note.revision
        ? { ...stored, note }
        : {
            note,
            content: note.content,
            answer: note.answer,
            savedContent: note.content,
            savedAnswer: note.answer,
            documents: cardDocuments(note.content, note.answer, note.documents),
          };
    if (stored === this.current && stored?.note.revision === note.revision && this.editors) {
      draft.questionState = this.editors.question.snapshot();
      draft.answerState = this.editors.answer?.snapshot();
    }
    const anchors = (opened.anchors ?? []).map(entry => entry.anchor);
    const storedHighlights = opened.highlights;
    const nextHighlights: HighlightVisibility = {
      extract: storedHighlights?.extract ?? true,
      cloze: storedHighlights?.cloze ?? true,
      topic: storedHighlights?.topic ?? true,
      related: storedHighlights?.related ?? true,
      prerequisite: storedHighlights?.prerequisite ?? storedHighlights?.related ?? true,
    };
    const splitValue = Number(opened.cardSplit) || 50;
    const presentation = options.presentation(draft);
    const stage = document.createElement('div');
    stage.className = 'workspace-stage';
    const prepared: ReadingEditor[] = [];
    const make = (host: HTMLElement, section: 'question' | 'answer') => {
      const editor = new ReadingEditor(host, {
        value: section === 'answer' ? draft.answer : draft.content,
        document: section === 'answer' ? draft.documents.answer : draft.documents.content,
        label: note.kind === 'cloze' ? (section === 'answer' ? t('答案区') : t('编辑区')) : t('笔记正文'),
        section,
        anchors,
        highlights: options.effectiveHighlights ? options.effectiveHighlights(nextHighlights) : nextHighlights,
        textOnlyCursor: note.kind === 'cloze',
        readOnly: presentation.readOnly,
        mode: options.mode,
        audioAutoplay: options.audioAutoplay,
        snapshot: section === 'answer' ? draft.answerState : draft.questionState,
        onStructureChange: this.deps.onStructureChange,
        onChange: (value, typing, document, composition, anchors) =>
          this.change(draft, section, value, typing, document, composition, anchors),
        onNavigate: this.deps.onNavigate,

        onNavigateChoice: this.deps.onNavigateChoice,
        onInsertMenu: this.deps.onInsertMenu,
        onAnchorContext: this.deps.onAnchorContext,
        onSelectionContext: this.deps.onSelectionContext,
        onSelectionDrag: this.deps.onSelectionDrag,
        onImageContext: (event, image) => this.deps.onImageContext(draft, section, event, image),
        onAttachments: this.deps.onAttachments,
        onError: this.deps.onError,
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
        const storeSplit = () => void this.deps.request('settingSet', { key: 'cardSplit:' + note.id, value: ratio });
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
