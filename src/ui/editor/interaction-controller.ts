/** 编辑器鼠标交互、公式导航、附件剪贴板与选区拖拽管理。 */
import { EditorSelection, EditorState, Transaction, type Extension, type StateField } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  keymap,
  type Decoration,
  type DecorationSet,
} from '@codemirror/view';
import { history, historyField, historyKeymap, invertedEffects, undoDepth } from '@codemirror/commands';
import { defaultKeymap } from '@codemirror/commands';
import { separateTableParagraph } from './widgets/table-source';
import { t } from '../../core/i18n';
import type { AttachmentDocument } from '../../core/attachment-document';
import type { Asset } from '../../core/model';
import { type TextAnchorEdit } from '../primitives';
import { fileLink } from './markdown-ext';
import { attachmentField, resetAutoplay, setAttachmentObjects, startAutomaticPlayback } from './attachments';
import { copyEditorObjects, pasteEditorObjects, type EditorClipboardHost } from './clipboard-dnd';
import { lineSelection, trimPointerSelection } from './selection-trim';
import {
  createClipboardHost,
  readDroppedImage,
  handleFilesAction,
  pickAttachments,
  insertFileLinkAction,
  insertAttachmentsIntoEditorAction,
} from './attachment-actions';
import { focusChanged, focusedField, redraw, type EditorOptions } from './core-setup';
import { leaveFormula, moveVerticalCursor } from './cursor-nav';
import { hitsText } from './mouse-pointer';
import { trackSelectionDrag } from './selection-drag';
import type { ReadingPointMark } from './reading-points';
import { restoreDocument } from './restore-document';
import { ChangeDelivery, handleViewUpdate } from './change-emitter';
import { hiddenMarkdownMarker } from './decorations';
import { hiddenCalloutBody } from './quotes';
import type { BlockDecorationState } from './decorations';
import type { ViewPlugin as CMViewPlugin } from '@codemirror/view';

export interface InteractionHost {
  readonly view: EditorView;
  readonly destroyed: boolean;
  readonly blockField: () => StateField<BlockDecorationState>;
  readonly inlinePlugin: () => CMViewPlugin<{ decorations: DecorationSet }> | null;
  readonly currentSyntaxMode: () => 'full' | 'no-table' | 'fast';
  readonly reconfigureSyntax: (mode: 'full' | 'fast') => void;
  readonly anchorHits: (target: EventTarget | null) => Array<{ id: string; prerequisite: boolean }>;
  readonly highlightTypes: (ids: string[]) => Record<string, string>;
  readonly sourcePosition: (at: number) => number;
  readonly scheduleRedraw: () => void;
  readonly anchorEditsFor: (tr: Transaction) => TextAnchorEdit[];
}

/** 编辑器鼠标/键盘交互、公式导航、附件插入与选区拖拽。 */
export class InteractionController {
  private destroyed = false;
  private readonly mouseEvents = new AbortController();
  private readonly changes = new ChangeDelivery();
  private mousePress: EditorState | null = null;
  private mousePoint: { x: number; y: number; target: Element | null } | null = null;
  private cursorFrame = 0;
  private undoPending = false;
  private selectionDrag: { section: 'question' | 'answer'; from: number; to: number } | null = null;

  constructor(
    private readonly options: EditorOptions,
    private host: InteractionHost,
  ) {}

  /** 视图创建后绑定真实 host（含 view 引用）。 */
  bindHost(host: InteractionHost): void {
    this.host = host;
  }

  /** 基础视图扩展：历史、选区、原子区间、翻译短语与输入/更新监听。 */
  baseExtensions(): Extension[] {
    const atomicFilter = (_from: number, _to: number, value: Decoration) =>
      value === hiddenMarkdownMarker ||
      value === hiddenCalloutBody ||
      value.spec.widget?.type === 'media' ||
      value.spec.widget?.tableFrom !== undefined;
    return [
      history({ newGroupDelay: 800 }),
      focusedField,
      drawSelection(),
      lineSelection,
      dropCursor(),
      highlightActiveLine(),
      trimPointerSelection(),
      invertedEffects.of(tr =>
        tr.startState.field(attachmentField) !== tr.state.field(attachmentField)
          ? [setAttachmentObjects.of(tr.startState.field(attachmentField))]
          : [],
      ),
      EditorState.transactionFilter.of(tr =>
        separateTableParagraph(tr, state => state.field(this.host.blockField()).decos),
      ),
      EditorView.atomicRanges.of(view =>
        view.state.field(this.host.blockField()).decos.update({
          filter: (_from, _to, value) => value.spec.widget?.tableFrom !== undefined && value.spec.widget.editable,
        }),
      ),
      EditorView.atomicRanges.of(view => {
        const inline = view.plugin(this.host.inlinePlugin()!)?.decorations;
        const set: DecorationSet = inline ?? view.state.field(this.host.blockField()).decos;
        return set.update({ filter: atomicFilter });
      }),
      EditorState.transactionFilter.of(tr =>
        this.undoPending &&
        !tr.isUserEvent('undo.workspace') &&
        (tr.docChanged || tr.effects.some(effect => effect.is(setAttachmentObjects)))
          ? []
          : tr,
      ),
      EditorState.phrases.of({
        'Control character': t('控制字符'),
        close: t('关闭'),
        'Fold line': t('折叠行'),
        'Unfold line': t('展开行'),
        'Folded lines': t('已折叠行'),
        'Unfolded lines': t('已展开行'),
        to: t('至'),
        'folded code': t('已折叠代码'),
        unfold: t('展开'),
      }),
      EditorView.contentAttributes.of({ 'aria-label': this.options.label, spellcheck: 'false', tabindex: '0' }),
      keymap.of([
        { key: 'ArrowRight', run: view => this.leaveFormula(view) },
        { key: 'Escape', run: view => this.leaveFormula(view) },
        { key: 'ArrowUp', run: view => this.moveVerticalCursor(view) },
        { key: 'ArrowDown', run: view => this.moveVerticalCursor(view) },
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.inputHandler.of((view, from, to, input) => {
        if (view.state.readOnly || input !== '$' || from === to || view.composing) return false;
        const selection = view.state.selection.main;
        if (from !== selection.from || to !== selection.to) return false;
        view.dispatch({
          changes: [
            { from, insert: '$' },
            { from: to, insert: '$' },
          ],
          selection: EditorSelection.single(selection.anchor + 1, selection.head + 1),
          userEvent: 'input.type.math',
        });
        return true;
      }),
      EditorView.updateListener.of(update => this.onUpdate(update)),
      EditorView.domEventHandlers({
        compositionstart: () => false,
        focus: (_, view) => {
          queueMicrotask(() => {
            if (!this.destroyed) view.dispatch({ effects: [focusChanged.of(true), redraw.of()] });
          });
          return false;
        },
        blur: (_, view) => {
          queueMicrotask(() => {
            if (!this.destroyed) view.dispatch({ effects: [focusChanged.of(false), redraw.of()] });
          });
          return false;
        },
        mousedown: event => this.onMouseDown(event),
        click: event => this.onClick(event),
        mousemove: event => this.onMouseMove(event),
        mouseleave: () => {
          this.clearMousePointer();
          return false;
        },
        contextmenu: (event, view) => this.onContextMenu(event, view),
        copy: event => this.copyObjects(event, false),
        cut: event => this.copyObjects(event, true),
        paste: event => this.handleFiles(event.clipboardData?.files, event) || this.pasteObjects(event),
        drop: (event, view) => this.onDrop(event, view),
        dragover: event => {
          if (
            !this.host.view.state.readOnly &&
            Array.from(event.dataTransfer?.types || []).some(type =>
              ['Files', 'text/html', 'text/uri-list'].includes(type),
            )
          ) {
            event.preventDefault();
            return true;
          }
          return false;
        },
      }),
    ];
  }

  /** 窗口级监听：链接修饰键、选区拖拽与鼠标按下追踪（destroy 时统一 abort）。 */
  attachWindowListeners(): void {
    const { signal } = this.mouseEvents;
    const updateLinkModifier = (event: KeyboardEvent) =>
      this.host.view.dom.classList.toggle('is-link-modifier', event.ctrlKey);
    window.addEventListener('keydown', updateLinkModifier, { capture: true, signal });
    window.addEventListener('keyup', updateLinkModifier, { capture: true, signal });
    window.addEventListener('blur', () => this.host.view.dom.classList.remove('is-link-modifier'), { signal });
    const finish = () => {
      if (!this.mousePress) return;
      this.mousePress = null;
      this.host.scheduleRedraw();
    };
    this.host.view.contentDOM.addEventListener(
      'mousedown',
      event => {
        if (
          event.button !== 0 ||
          event.ctrlKey ||
          event.metaKey ||
          this.host.view.state.readOnly ||
          this.options.mode === 'source' ||
          (event.target as Element).closest('.cm-editor') !== this.host.view.dom
        )
          return;
        this.mousePress = this.host.view.state;
      },
      { capture: true, signal },
    );
    window.addEventListener(
      'mousemove',
      event => {
        if (this.mousePress && !(event.buttons & 1)) finish();
      },
      { capture: true, signal },
    );
    this.host.view.contentDOM.addEventListener('dragend', finish, { signal });
    window.addEventListener(
      'mouseup',
      event => {
        if (event.button === 0) finish();
      },
      { capture: true, signal },
    );
    window.addEventListener('pointercancel', finish, { signal });
    window.addEventListener('blur', finish, { signal });
    trackSelectionDrag(
      this.host.view,
      {
        sourcePosition: this.host.sourcePosition,
        onSelectionDrag: this.options.onSelectionDrag,
      },
      signal,
      () => this.selectionDrag,
      state => {
        this.selectionDrag = state;
      },
    );
  }

  /** 文档/选区变化：公式选区重绘、语法降级迟滞与变更防抖派发。 */
  private onUpdate(update: import('@codemirror/view').ViewUpdate): void {
    handleViewUpdate(
      update,
      {
        beforeChange: this.options.beforeChange,
        currentSyntaxMode: () => this.host.currentSyntaxMode(),
        reconfigureSyntax: mode => this.host.reconfigureSyntax(mode),
        anchorEditsFor: tr => this.host.anchorEditsFor(tr),
        onChange: this.options.onChange,
        onStructureChange: this.options.onStructureChange,
      },
      this.changes,
    );
  }

  get hasPendingChange(): boolean {
    return this.changes.waiting;
  }

  flushPendingChange(): void {
    this.changes.flush();
  }

  private leaveFormula(view: EditorView): boolean {
    return leaveFormula(view, allDecorations(view, this.host));
  }

  private moveVerticalCursor(view: EditorView): boolean {
    const forward = view.state.selection.main.head >= view.state.selection.main.from;
    return moveVerticalCursor(view, allDecorations(view, this.host), forward);
  }

  private onMouseDown(event: MouseEvent): boolean {
    if (event.button === 0 && event.ctrlKey && (event.target as Element)?.closest('[data-editor-link]')) {
      event.preventDefault();
      return true;
    }
    if (!event.ctrlKey && !event.metaKey) return false;

    const ids = [...new Set(this.host.anchorHits(event.target).map(hit => hit.id))];
    if (!ids.length) return false;
    event.preventDefault();
    event.stopPropagation();
    if (ids.length === 1) this.options.onNavigate(ids[0]!);
    else if (this.options.onNavigateChoice)
      this.options.onNavigateChoice(ids, { x: event.clientX, y: event.clientY }, this.host.highlightTypes(ids));
    else this.options.onNavigate(ids[0]!);
    return true;
  }

  private onClick(event: MouseEvent): boolean {
    const link = (event.target as Element)?.closest<HTMLElement>('[data-editor-link]');
    const url = link?.dataset.editorLink;
    if (!url) return false;
    event.preventDefault();
    if (event.button !== 0 || !event.ctrlKey) return true;
    if (fileLink.test(url))
      void window.reading
        .request('openFileLink', { url })
        .catch(error => this.options.onError(error instanceof Error ? error.message : String(error)));
    else window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  }

  private onMouseMove(event: MouseEvent): boolean {
    this.host.view.dom.classList.toggle('is-link-modifier', event.ctrlKey);
    if (this.options.textOnlyCursor) this.updateMousePointer(event);
    return false;
  }

  private onContextMenu(event: MouseEvent, view: EditorView): boolean {
    const selected = view.state.selection.main;
    if (!view.state.readOnly && selected.from !== selected.to && this.options.onSelectionContext) {
      event.preventDefault();
      this.options.onSelectionContext(
        event,
        this.options.section,
        this.host.sourcePosition(selected.from),
        this.host.sourcePosition(selected.to),
      );
      return true;
    }
    const ids = this.host.anchorHits(event.target);
    if (ids.length && this.options.onAnchorContext) {
      event.preventDefault();
      this.options.onAnchorContext(event, ids, this.options.section);
      return true;
    }
    if (view.state.readOnly) return false;
    const at = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
    event.preventDefault();
    const line = view.state.doc.lineAt(at);
    const addReadingPoint = this.options.onAddReadingPoint
      ? () =>
          this.options.onAddReadingPoint?.(
            this.options.section,
            this.host.sourcePosition(line.from),
            this.host.sourcePosition(line.to),
          )
      : undefined;
    this.options.onInsertMenu(
      event,
      () => this.pickAttachments(at),
      () => void this.insertFileLink(at),
      addReadingPoint,
    );
    return true;
  }

  private onDrop(event: DragEvent, view: EditorView): boolean {
    const files = event.dataTransfer?.files;
    if (view.state.readOnly) return false;
    const source = files?.length ? null : this.droppedImageSource(event.dataTransfer);
    if (!files?.length && !source) return false;
    const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (position !== null) view.dispatch({ selection: { anchor: position } });
    if (source) {
      event.preventDefault();
      const at = view.state.selection.main.head;
      void this.insertAttachments(() => window.reading.importWebImage(source), at, at, false);
      return true;
    }
    return this.handleFiles(files, event);
  }

  private updateMousePointer(event: MouseEvent): void {
    this.mousePoint = {
      x: event.clientX,
      y: event.clientY,
      target: event.target instanceof Element ? event.target : null,
    };
    if (this.cursorFrame) return;
    this.cursorFrame = requestAnimationFrame(() => {
      this.cursorFrame = 0;
      if (this.destroyed || !this.mousePoint) return;
      const interactive = this.mousePoint.target?.closest(
        'a:not([data-editor-link]),button,input,textarea,audio,video,.reading-media',
      );
      this.host.view.dom.classList.toggle('is-over-text', !interactive && hitsText(this.host.view, this.mousePoint!));
    });
  }

  private clearMousePointer(): void {
    if (this.cursorFrame) cancelAnimationFrame(this.cursorFrame);
    this.cursorFrame = 0;
    this.mousePoint = null;
    this.host.view?.dom.classList.remove('is-over-text');
  }

  private clipboardHost(): EditorClipboardHost {
    return createClipboardHost(this.host.view, () => this.destroyed, this.options.onAttachments, this.options.onError);
  }
  private droppedImageSource(transfer: DataTransfer | null): string | null {
    return readDroppedImage(transfer);
  }
  private handleFiles(files: FileList | null | undefined, event: Event): boolean {
    return handleFilesAction(this.host.view, files, event, this.options.onAttachments);
  }

  private pickAttachments(at: number): void {
    pickAttachments(this.host.view, this.clipboardHost(), at);
  }
  private insertFileLink(at: number): Promise<void> {
    return insertFileLinkAction(this.host.view, this.clipboardHost(), at);
  }

  private insertAttachments(load: () => Promise<Asset[]>, from: number, to: number, replace: boolean): Promise<void> {
    return insertAttachmentsIntoEditorAction(this.clipboardHost(), load, from, to, replace);
  }
  private copyObjects(event: ClipboardEvent, cut: boolean): boolean {
    return copyEditorObjects(this.host.view, event, cut);
  }
  private pasteObjects(event: ClipboardEvent): boolean {
    return pasteEditorObjects(this.host.view, event);
  }
  /** 文档快照恢复（前缀 diff + 滚动锚定，失败回退 setState）。 */
  restoreDocument(document: AttachmentDocument, caret?: number, points?: readonly ReadingPointMark[]): void {
    restoreDocument(this.host.view, document, caret, points);
  }

  selectedDocument(): AttachmentDocument {
    const { state } = this.host.view,
      { from, to } = state.selection.main;
    const objects = state
      .field(attachmentField)
      .filter(entry => entry.at >= from && entry.at < to)
      .map(entry => ({ ...entry, at: entry.at - from }));
    return { text: state.doc.sliceString(from, to), objects };
  }

  setMediaVisible(visible: boolean): void {
    for (const media of this.host.view.dom.querySelectorAll<HTMLMediaElement>('audio,video')) {
      if (!visible) {
        media.pause();
        resetAutoplay(media);
      } else if (media.hasAttribute('data-auto-playback')) startAutomaticPlayback(media);
    }
  }

  setUndoPending(pending: boolean): void {
    this.undoPending = pending;
  }

  canUndo(): boolean {
    return undoDepth(this.host.view.state) > 0;
  }

  snapshot(): ReturnType<EditorState['toJSON']> {
    return this.host.view.state.toJSON({ history: historyField, attachments: attachmentField });
  }

  destroy(): void {
    this.destroyed = true;
    this.mouseEvents.abort();
    this.changes.cancel();
    cancelAnimationFrame(this.cursorFrame);
    this.clearMousePointer();
    this.host.view.destroy();
  }
}

/** 收集块级 + 行内两套装饰集供公式导航使用。 */
function allDecorations(view: EditorView, host: Pick<InteractionHost, 'blockField' | 'inlinePlugin'>): DecorationSet[] {
  const sets = [view.state.field(host.blockField()).decos];
  const inline = view.plugin(host.inlinePlugin()!)?.decorations;
  if (inline) sets.push(inline as DecorationSet);
  return sets;
}
