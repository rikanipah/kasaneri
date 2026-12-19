/** 编辑器纯封装入口：对外暴露 ReadingEditor 门面与类型定义。 */
import type { AttachmentDocument } from '../../core/attachment-document';
import type { Anchor, AnchorRangeUpdate, HighlightVisibility } from '../../core/model';
import type { EditorMode, EditorOptions } from './core-setup';
import type { AttachmentTarget } from './widgets';
import { Compartment, EditorState, Transaction, type StateField, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { unfoldAll } from '@codemirror/language';
import { historyField } from '@codemirror/commands';
import { t } from '../../core/i18n';
import { tableLayoutScope } from './widgets/table-layout';
import { pendingCells } from './widgets/table-dom';
import { SyntaxController } from './syntax-controller';
import {
  createBlockDecorationField,
  createInlineDecorationPlugin,
  destroyHydration,
  scheduleSelectionRedraw,
} from './hydration-controller';
import { AnchorController } from './anchor-controller';
import { InteractionController, type InteractionHost } from './interaction-controller';
import { focusedField, escapedFormulaField, redraw } from './core-setup';
import { attachmentField } from './attachments';
import { foldedCallouts } from './quotes';
import { type EditorDecorationInput, type BlockDecorationState } from './decorations';
import { expanded, mapPointOffsets, storedPoints, switchAttachmentMode, sourceAttachments } from './source-attachments';
import { readLegacyDocument } from '../../core/attachment-document';
import { readingPointExtension, type ReadingPointMark } from './reading-points';
import {
  addEditorReadingPoint,
  clearEditorReadingPointFlash,
  locateEditorReadingPoint,
  removeEditorReadingPoint,
  renameEditorReadingPoint,
  syncEditorReadingPointVisibility,
} from './reading-point-actions';
import { collectAnchorHits, editorModeExtensions } from './editor-helpers';

export type { AttachmentTarget, EditorMode, EditorOptions };

/** 源码编辑器门面：组合语法/水合/锚点/交互四个控制器，暴露稳定对外 API。 */
export class ReadingEditor {
  /** 底层 CodeMirror 视图（宿主层只读访问）。 */
  get view(): EditorView { return this.viewField; }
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
    const initialMode = this.syntax.initialMode();
    const decorationHost = {
      destroyed: false,
      trackFormatAnchors: (tr: Transaction) => {
        if (!tr.isUserEvent('select.attachmentMode')) this.anchors.trackAnchorChanges(tr);
      },
      decorationInput: (state: EditorState) => this.decorationInput(state),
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
    const stored = options.document?.objects.length ? options.document : readLegacyDocument(options.value, options.mode === 'source');
    const initial = options.mode === 'source' ? expanded(stored) : stored;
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
      anchorHits: (target: EventTarget | null) => this.anchorHits(target),
      highlightTypes: (ids: string[]) => this.anchors.highlightTypes(ids),
      sourcePosition: (at: number) => this.anchors.sourcePosition(at),
      scheduleRedraw: () => scheduleSelectionRedraw(this.viewField),
      anchorEditsFor: (tr: Transaction) => this.anchors.editsFor(tr),
    };
    this.interaction = new InteractionController(options, hostBundle);
    const extensions: Extension[] = [
      tableLayoutScope.of(options.tableLayoutScope ?? ''),
      this.blockDecorationField,
      inlinePlugin,
      this.editabilityCompartment.of(this.modeExtensions()),
      EditorView.lineWrapping,
      ...this.syntax.configure(),
      this.syntaxCompartment.of(this.syntax.syntaxExtensions(initialMode)),
      attachmentField.init(() => initial.objects),
      readingPointExtension({
        points: options.mode === 'source'
          ? mapPointOffsets(options.readingPoints ?? [], stored.objects, true)
          : options.readingPoints ?? [],
        visible: options.highlights?.readingPoint !== false,
        flashingId: null,
      }, options.onReadingPointsChanged),
      escapedFormulaField,
      foldedCallouts,
      ...this.interaction.baseExtensions(),
    ];
    let state: EditorState;
    try {
      state =
        (options.snapshot as { doc?: string } | undefined)?.doc === initial.text
          ? EditorState.fromJSON(
              options.snapshot,
              { extensions },
              { history: historyField, attachments: attachmentField },
            )
          : EditorState.create({ doc: initial.text, extensions });
    } catch {
      state = EditorState.create({ doc: initial.text, extensions });
    }
    this.viewField = new EditorView({ state, parent: host });
    this.anchors.bindView(this.viewField);
    this.interaction.bindHost({ ...hostBundle, view: this.viewField });
    this.interaction.attachWindowListeners();
    if (options.anchors.length) this.setAnchors(options.anchors);
  }

  private decorationInput(state: EditorState): EditorDecorationInput {
    const objects = state.field(attachmentField);
    return {
      state,
      mode: this.options.mode,
      section: this.options.section,
      anchors: this.options.anchors,
      highlights: this.options.highlights,
      audioAutoplay: this.options.audioAutoplay,
      mousePress: this.mousePress,
      focusedField,
      escapedFormulaField,
      anchorMap: (anchor: Anchor) => this.anchors.anchorMap(anchor),
      onNavigate: this.options.onNavigate,
      onImageContext: this.options.onImageContext,
      fastMode: this.syntax.currentMode === 'fast',
      bypassTableAst: this.syntax.currentMode !== 'full',
      placedAnchors: this.anchors.placedCache(state, objects) ?? undefined,
    };
  }

  private anchorHits(target: EventTarget | null) {
    return collectAnchorHits(target, this.viewField.contentDOM);
  }

  private reconfigureSyntax(mode: 'full' | 'fast'): void {
    if (mode === 'fast') this.syntax.downgrade(this.viewField);
    else this.syntax.restore(this.viewField);
  }

  private modeExtensions(): Extension[] {
    return [sourceAttachments.of(this.options.mode === 'source'), editorModeExtensions(this.options.mode, this.options.readOnly)];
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

  focus(): void { this.viewField.focus(); }
  get hasPendingChange(): boolean { return this.interaction.hasPendingChange || !!pendingCells.get(this.viewField)?.changed(); }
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

  setUndoPending(pending: boolean): void { this.interaction.setUndoPending(pending); }
  canUndo(): boolean { return this.interaction.canUndo(); }
  attachmentDocument(): AttachmentDocument { return this.anchors.attachmentDocument(); }

  restoreDocument(document: AttachmentDocument, caret?: number, points?: readonly ReadingPointMark[]): void {
    if (this.options.mode === 'source') {
      this.interaction.restoreDocument(expanded(document), caret, points && mapPointOffsets(points, document.objects, true));
    } else this.interaction.restoreDocument(document, caret, points);
  }

  selectedDocument(): AttachmentDocument { return this.interaction.selectedDocument(); }
  sourcePosition(at: number): number { return this.anchors.sourcePosition(at); }
  editorPosition(at: number): number { return this.anchors.editorPosition(at); }
  setMediaVisible(visible: boolean): void { this.interaction.setMediaVisible(visible); }

  setAnchors(anchors: Anchor[]): void {
    this.options.anchors = anchors;
    this.anchors.setAnchors(anchors);
  }

  anchorRangesForSave(): AnchorRangeUpdate[] { return this.anchors.anchorRangesForSave(); }

  setHighlights(value: Partial<HighlightVisibility>): void {
    this.options.highlights = { ...(this.options.highlights ?? {}), ...value };
    this.anchors.setHighlights(value);
    syncEditorReadingPointVisibility(this.viewField, value.readingPoint);
  }

  /** 当前编辑区完整阅读点列表（隐藏正文高亮时仍完整可读）。 */
  listReadingPoints(): readonly ReadingPointMark[] { return storedPoints(this.viewField.state); }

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

  removeReadingPoint(id: string): boolean {
    return removeEditorReadingPoint(this.viewField, id);
  }

  locateReadingPoint(id: string): ReadingPointMark | null { return locateEditorReadingPoint(this.viewField, id); }

  clearReadingPointFlash(): boolean { return clearEditorReadingPointFlash(this.viewField); }

  selectSource(anchor: Anchor): boolean { return this.anchors.selectSource(anchor); }
  destroy(): void { this.interaction.destroy(); destroyHydration(this.viewField); }
}
