/** 装饰子包聚合出口：类型、编辑辅助与块级/行内/状态机模块再导出。 */
import { StateEffect, type EditorState, type StateField } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { Decoration } from '@codemirror/view';
import type { Anchor, HighlightVisibility } from '../../../core/model';
import type { AttachmentTarget } from '../widgets';
import { type PlacedAnchor } from './anchor-decorations';
import { isInsideFenceFast, LARGE_DOC_FAST_THRESHOLD } from './fast-scan';

export type { PlacedAnchor } from './anchor-decorations';

export {
  getDocScanCache,
  hasGiantPipeTable,
  mergeIntervals,
  shouldUseFastSyntaxMode,
  unhydratedGaps,
  type DocScanCache,
} from './fast-scan';
export { collectPlacedAnchors } from './anchor-decorations';
export { blockMathPattern, collectBlockRanges } from './block-decorations';
export {
  buildBlockDecorations,
  updateBlockDecorations,
  createBlockDecorationState,
  updateBlockDecorationState,
  type BlockDecorationState,
} from './block-state';
export { buildViewportDecorations } from './inline-decorations';

export const BLOCK_HYDRATE_THRESHOLD = 64_000;
export const BLOCK_HYDRATE_INITIAL = 24_000;
export const hydrateBlocksEffect = StateEffect.define<{ from: number; to: number }>();

export const hiddenMarkdownMarker = Decoration.replace({});

/** 编辑器装饰输入：块级/行内装饰构建共用的上下文。 */
export interface EditorDecorationInput {
  state: EditorState;
  mode?: 'live' | 'source' | 'reading';
  section: 'question' | 'answer';
  anchors: Anchor[];
  highlights?: Partial<HighlightVisibility>;
  audioAutoplay?: boolean;
  mousePress: EditorState | null;
  focusedField: StateField<boolean>;
  escapedFormulaField: StateField<number | null>;
  anchorMap: (anchor: Anchor) => Map<string, Array<{ start: number; end: number }>>;
  onNavigate: (id: string) => void;
  onImageContext?: (event: MouseEvent, attachment: AttachmentTarget) => void;
  placedAnchors?: readonly PlacedAnchor[];
  fastMode?: boolean;
  bypassTableAst?: boolean;
}

/** 编辑编辑辅助：语法树/编辑态/选区判定闭包工厂。 */
export function makeEditHelpers(input: EditorDecorationInput) {
  const { state, mousePress, focusedField, escapedFormulaField } = input;
  const fastMode = input.fastMode ?? state.doc.length > LARGE_DOC_FAST_THRESHOLD;
  const tree = fastMode ? null : syntaxTree(state);
  const displayState = mousePress?.doc === state.doc ? mousePress : state;
  const editing = !state.readOnly && displayState.field(focusedField);
  const escapedFormula = displayState.field(escapedFormulaField);
  const displayedSelection = displayState.selection.main;
  const head = displayedSelection.head;
  const inside = (from: number, to: number, includeStart = false) =>
    editing && displayedSelection.empty && (includeStart ? head >= from : head > from) && head <= to;
  const touches = (from: number, to: number) =>
    editing && !displayedSelection.empty && displayedSelection.from < to && displayedSelection.to > from;
  const within = (position: number, names: RegExp) => {
    if (!tree) return false;
    for (let syntax = tree.resolveInner(position, 1); syntax.parent; syntax = syntax.parent) {
      if (names.test(syntax.name)) return true;
    }
    return false;
  };
  const inCode = (position: number) =>
    tree ? within(position, /Code|HTMLBlock/) : isInsideFenceFast(state.doc, position);
  return { tree, fastMode, editing, escapedFormula, head, inside, touches, within, inCode };
}

/** 源码模式公式 token 高亮（命令/数字/括号分色）。 */
export function pushMathSourceTokens(
  result: import('@codemirror/state').Range<import('@codemirror/view').Decoration>[],
  formulaStart: number,
  value: string,
): void {
  result.push(Decoration.mark({ class: 'math-source' }).range(formulaStart, formulaStart + value.length));
  for (const token of value.matchAll(/\\[A-Za-z]+|\\[()[\]]|\$\$?|[{}]|\d+(?:\.\d+)?/g)) {
    const tokenText = token[0];
    const className = /^\\[A-Za-z]/.test(tokenText)
      ? 'math-command'
      : /^\d/.test(tokenText)
        ? 'math-number'
        : /[{}]/.test(tokenText)
          ? 'math-brace'
          : 'md-syntax-marker';
    result.push(
      Decoration.mark({ class: className }).range(
        formulaStart + token.index!,
        formulaStart + token.index! + tokenText.length,
      ),
    );
  }
}
