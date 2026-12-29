/** 编辑器门面辅助：锚点命中收集、模式扩展、装饰输入装配与初始状态构建。 */
import { historyField } from '@codemirror/commands';
import { type Compartment, EditorState, type Extension, type StateField } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { readLegacyDocument } from '../../core/attachment-document';
import type { Anchor } from '../../core/model';
import type { AnchorController } from './anchor-controller';
import { attachmentField } from './attachments';
import { type EditorMode, type EditorOptions, escapedFormulaField, focusedField } from './core-setup';
import type { BlockDecorationState, EditorDecorationInput } from './decorations';
import type { InteractionController } from './interaction-controller';
import { foldedCallouts } from './quotes';
import { readingPointExtension } from './reading-points';
import { expanded, mapPointOffsets } from './source-attachments';
import type { SyntaxController } from './syntax-controller';
import { tableLayoutScope } from './widgets/table-layout';

/** 从事件目标向上收集 data-anchor-node / data-prerequisite-nodes 命中。 */
export function collectAnchorHits(
  target: EventTarget | null,
  root: HTMLElement | null,
): Array<{ id: string; prerequisite: boolean }> {
  const hits = new Map<string, { id: string; prerequisite: boolean }>();
  for (
    let element = target instanceof HTMLElement ? target : target instanceof Element ? target.parentElement : null;
    element && element !== root;
    element = element.parentElement
  ) {
    const { anchorNode, anchorNodes, prerequisiteNodes } = element.dataset;
    for (const id of [anchorNode, ...(anchorNodes?.split(' ') ?? [])]) {
      if (id) hits.set('anchor:' + id, { id, prerequisite: false });
    }
    for (const id of prerequisiteNodes?.split(' ') ?? []) {
      if (id) hits.set('prerequisite:' + id, { id, prerequisite: true });
    }
  }
  return [...hits.values()];
}

/** 编辑模式扩展：实时/源码可编辑，浏览模式只读。 */
export function editorModeExtensions(mode: EditorMode | undefined, readOnlyOption: boolean | undefined): Extension[] {
  const effective = mode ?? 'live';
  const readOnly = !!readOnlyOption || effective === 'reading';
  return [
    EditorState.readOnly.of(readOnly),
    EditorView.editable.of(!readOnly),
    EditorView.editorAttributes.of({ 'data-editor-mode': effective }),
  ];
}

/** 构造编辑器块/行内装饰渲染所需的当前状态快照。 */
export function buildEditorDecorationInput(
  state: EditorState,
  options: EditorOptions,
  anchors: AnchorController,
  syntax: SyntaxController,
  mousePress: EditorState | null,
): EditorDecorationInput {
  const objects = state.field(attachmentField);
  return {
    state,
    mode: options.mode,
    section: options.section,
    anchors: options.anchors,
    highlights: options.highlights,
    audioAutoplay: options.audioAutoplay,
    mousePress,
    focusedField,
    escapedFormulaField,
    anchorMap: (anchor: Anchor) => anchors.anchorMap(anchor),
    onNavigate: options.onNavigate,
    onImageContext: options.onImageContext,
    fastMode: syntax.currentMode === 'fast',
    bypassTableAst: syntax.currentMode !== 'full',
    placedAnchors: anchors.placedCache(state, objects) ?? undefined,
  };
}

/** 装配编辑器全套扩展并按需从快照恢复初始 CodeMirror 状态。 */
export function createEditorInitialState(
  options: EditorOptions,
  syntax: SyntaxController,
  interaction: InteractionController,
  blockDecorationField: StateField<BlockDecorationState>,
  inlinePlugin: Extension,
  editability: Extension,
  syntaxCompartment: Compartment,
): EditorState {
  const initialMode = syntax.initialMode();
  const stored = options.document?.objects.length
    ? options.document
    : readLegacyDocument(options.value, options.mode === 'source');
  const initial = options.mode === 'source' ? expanded(stored) : stored;
  const extensions: Extension[] = [
    tableLayoutScope.of(options.tableLayoutScope ?? ''),
    blockDecorationField,
    inlinePlugin,
    editability,
    EditorView.lineWrapping,
    ...syntax.configure(),
    syntaxCompartment.of(syntax.syntaxExtensions(initialMode)),
    attachmentField.init(() => initial.objects),
    readingPointExtension(
      {
        points:
          options.mode === 'source'
            ? mapPointOffsets(options.readingPoints ?? [], stored.objects, true)
            : (options.readingPoints ?? []),
        visible: options.highlights?.readingPoint !== false,
        flashingId: null,
      },
      options.onReadingPointsChanged,
    ),
    escapedFormulaField,
    foldedCallouts,
    ...interaction.baseExtensions(),
  ];
  try {
    return (options.snapshot as { doc?: string } | undefined)?.doc === initial.text
      ? EditorState.fromJSON(options.snapshot, { extensions }, { history: historyField, attachments: attachmentField })
      : EditorState.create({ doc: initial.text, extensions });
  } catch {
    return EditorState.create({ doc: initial.text, extensions });
  }
}
