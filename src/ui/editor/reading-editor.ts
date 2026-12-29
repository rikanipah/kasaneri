/** 编辑器纯封装入口：对外暴露 ReadingEditor 门面与类型定义。 */
import { historyField } from '@codemirror/commands';
import { unfoldAll } from '@codemirror/language';
import { Compartment, type EditorState, type Extension, type StateField, type Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { AttachmentDocument } from '../../core/attachment-document';
import { t } from '../../core/i18n';
import type { Anchor, AnchorRangeUpdate, HighlightVisibility } from '../../core/model';
import { AnchorController } from './anchor-controller';
import { attachmentField } from './attachments';
import { type EditorMode, type EditorOptions, redraw } from './core-setup';
import type { BlockDecorationState } from './decorations';
import {
  buildEditorDecorationInput,
  collectAnchorHits,
  createEditorInitialState,
  editorModeExtensions,
} from './editor-helpers';
import {
  createBlockDecorationField,
  createInlineDecorationPlugin,
  destroyHydration,
  scheduleSelectionRedraw,
} from './hydration-controller';
import { InteractionController, type InteractionHost } from './interaction-controller';
import {
  addEditorReadingPoint,
  clearEditorReadingPointFlash,
  locateEditorReadingPoint,
  removeEditorReadingPoint,
  renameEditorReadingPoint,
  syncEditorReadingPointVisibility,
} from './reading-point-actions';
import { acceptReadingPointNames, type ReadingPointMark } from './reading-points';
import { expanded, mapPointOffsets, sourceAttachments, storedPoints, switchAttachmentMode } from './source-attachments';
import { SyntaxController } from './syntax-controller';
import type { AttachmentTarget } from './widgets';
import { pendingCells } from './widgets/table-dom';

export type { AttachmentTarget, EditorMode, EditorOptions };

/** 源码编辑器门面：组合语法/水合/锚点/交互四个控制器，暴露稳定对外 API。 */
export class ReadingEditor {
  /** 底层 CodeMirror 视图（宿主层只读访问）。 */
  get view(): EditorView {
    return this.viewField;
  }
  private readonly viewField: EditorView;
  private readonly syntax: SyntaxController;
  private readonly anchors: AnchorController;
  private readonly interaction: InteractionController;
  private readonly options: EditorOptions;
  private editabilityCompartment = new Compartment();
  private syntaxCompartment = new Compartment();
  private mousePress: EditorState | null = null;
  private blockDecorationField: StateField<BlockDecorationState>;

  constructor(host: HTMLElement, options: EditorOptions) {
    this.options = options;
    this.syntax = new SyntaxController({ options, onInitialMode: () => {} });
    const decorationHost = {
      destroyed: false,
      trackFormatAnchors: (tr: Transaction) => {
        if (!tr.isUserEvent('select.attachmentMode')) this.anchors.trackAnchorChanges(tr);
      },
      decorationInput: (state: EditorState) =>
        buildEditorDecorationInput(state, this.options, this.anchors, this.syntax, this.mousePress),
      blockField: () => this.blockDecorationField,
      currentSyntaxMode: () => this.syntax.currentMode,
      mousePress: () => this.mousePress,
    };
    this.blockDecorationField = createBlockDecorationField(decorationHost);
    const inlinePlugin = createInlineDecorationPlugin(decorationHost);
    this.anchors = new AnchorController(
      {
        section: options.section,
        anchors: options.anchors,
        highlights: options.highlights,
        mode: options.mode,
        onNavigate: options.onNavigate,
        onImageContext: options.onImageContext,
      },
      null,
    );
    const editor = this;
    const hostBundle: InteractionHost = {
      get view() {
        return editor.viewField;
      },
      destroyed: false,
      blockField: () => this.blockDecorationField,
      inlinePlugin: () => inlinePlugin,
      currentSyntaxMode: () => this.syntax.currentMode,
      reconfigureSyntax: (mode: 'full' | 'fast') => this.reconfigureSyntax(mode),
      anchorHits: (target: EventTarget | null) => collectAnchorHits(target, this.viewField.contentDOM),
      highlightTypes: (ids: string[]) => this.anchors.highlightTypes(ids),
      sourcePosition: (at: number) => this.anchors.sourcePosition(at),
      scheduleRedraw: () => scheduleSelectionRedraw(this.viewField),
      anchorEditsFor: (tr: Transaction) => this.anchors.editsFor(tr),
    };
    this.interaction = new InteractionController(options, hostBundle);
    const state = createEditorInitialState(
      options,
      this.syntax,
      this.interaction,
      this.blockDecorationField,
      inlinePlugin,
      this.editabilityCompartment.of(this.modeExtensions()),
      this.syntaxCompartment,
    );
    this.viewField = new EditorView({ state, parent: host });
    this.anchors.bindView(this.viewField);
    this.interaction.bindHost({ ...hostBundle, view: this.viewField });
    this.interaction.attachWindowListeners();
    if (options.anchors.length) this.setAnchors(options.anchors);
  }

  private reconfigureSyntax(mode: 'full' | 'fast'): void {
    if (mode === 'fast') this.syntax.downgrade(this.viewField);
    else this.syntax.restore(this.viewField);
  }

  private modeExtensions(): Extension[] {
    return [
      sourceAttachments.of(this.options.mode === 'source'),
      editorModeExtensions(this.options.mode, this.options.readOnly),
    ];
  }

  setMode(mode: EditorMode): void {
    if ((this.options.mode ?? 'live') === mode) return;
    this.flushPendingChange();
    this.options.mode = mode;
    if (mode === 'source') unfoldAll(this.viewField);
    this.viewField.dispatch(switchAttachmentMode(this.viewField.state, mode === 'source'), {
      effects: [this.editabilityCompartment.reconfigure(this.modeExtensions()), redraw.of()],
    });
  }

  focus(): void {
    this.viewField.focus();
  }

  get hasPendingChange(): boolean {
    return this.interaction.hasPendingChange || !!pendingCells.get(this.viewField)?.changed();
  }

  flushPendingChange(): void {
    const cell = pendingCells.get(this.viewField);
    if (cell?.composing()) throw new Error(t('请先确认或取消表格中正在输入的文字，再重试。'));
    if (cell?.changed()) cell.commit();
    this.interaction.flushPendingChange();
  }

  snapshot() {
    this.flushPendingChange();
    return this.viewField.state.toJSON({ history: historyField, attachments: attachmentField });
  }

  setUndoPending(pending: boolean): void {
    this.interaction.setUndoPending(pending);
  }

  canUndo(): boolean {
    return this.interaction.canUndo();
  }

  attachmentDocument(): AttachmentDocument {
    return this.anchors.attachmentDocument();
  }

  restoreDocument(document: AttachmentDocument, caret?: number, points?: readonly ReadingPointMark[]): void {
    if (this.options.mode === 'source') {
      this.interaction.restoreDocument(
        expanded(document),
        caret,
        points && mapPointOffsets(points, document.objects, true),
      );
    } else this.interaction.restoreDocument(document, caret, points);
  }

  selectedDocument(): AttachmentDocument {
    return this.interaction.selectedDocument();
  }

  sourcePosition(at: number): number {
    return this.anchors.sourcePosition(at);
  }

  editorPosition(at: number): number {
    return this.anchors.editorPosition(at);
  }

  setMediaVisible(visible: boolean): void {
    this.interaction.setMediaVisible(visible);
  }

  setAnchors(anchors: Anchor[]): void {
    this.options.anchors = anchors;
    this.anchors.setAnchors(anchors);
  }

  anchorRangesForSave(): AnchorRangeUpdate[] {
    return this.anchors.anchorRangesForSave();
  }

  setHighlights(value: Partial<HighlightVisibility>): void {
    this.options.highlights = { ...(this.options.highlights ?? {}), ...value };
    this.anchors.setHighlights(value);
    syncEditorReadingPointVisibility(this.viewField, value.readingPoint);
  }

  /** 当前编辑区完整阅读点列表（隐藏正文高亮时仍完整可读）。 */
  listReadingPoints(): readonly ReadingPointMark[] {
    return storedPoints(this.viewField.state);
  }

  /** 显式新增阅读点：无参数取当前选区或光标所在段；传原文坐标区间时换算为编辑器坐标。 */
  addReadingPointAt(anchor?: { sourceFrom: number; sourceTo: number }): ReadingPointMark | null {
    const options = anchor
      ? { from: this.anchors.editorPosition(anchor.sourceFrom), to: this.anchors.editorPosition(anchor.sourceTo) }
      : {};
    return addEditorReadingPoint(this.viewField, options);
  }

  renameReadingPoint(id: string, name: string): boolean {
    return renameEditorReadingPoint(this.viewField, id, name);
  }

  acceptReadingPointNames(changes: readonly { id: string; before: string; name: string }[]): void {
    acceptReadingPointNames(this.viewField, changes);
  }

  removeReadingPoint(id: string): boolean {
    return removeEditorReadingPoint(this.viewField, id);
  }

  locateReadingPoint(id: string): ReadingPointMark | null {
    return locateEditorReadingPoint(this.viewField, id);
  }

  clearReadingPointFlash(): boolean {
    return clearEditorReadingPointFlash(this.viewField);
  }

  selectSource(anchor: Anchor): boolean {
    return this.anchors.selectSource(anchor);
  }

  destroy(): void {
    this.interaction.destroy();
    destroyHydration(this.viewField);
  }
}
