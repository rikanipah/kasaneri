/** 构建编辑器实时预览装饰集：块级区间水合状态场 + 视口级行内插件。 */
import {
  countColumn,
  StateEffect,
  type EditorState,
  type Range as DecorationRange,
  type StateField,
  type Transaction,
} from '@codemirror/state';
import { Decoration, type DecorationSet } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { attachmentCharacter, type AttachmentObject } from '../core/attachment-document';
import type { Anchor, HighlightVisibility } from '../core/model';
import {
  externalUrl,
  TaskCheckbox,
  CodeBlockCopy,
  RichWidget,
  lastIndentGuideColumn,
  type AttachmentTarget,
} from './editor-widgets';
import { formulaMatches } from './editor-markdown';
import { headingFoldControl } from './editor-headings';
import { foldedCallouts, hiddenCalloutBody, quoteCallouts, QuoteCalloutMarker } from './editor-quotes';
import { attachmentField } from './editor-attachments';
import {
  alignBlockWindowEnd,
  appendFastViewportMarkdown,
  expandToBlockBoundary,
  getDocScanCache,
  hasGiantPipeTable,
  IntervalSet,
  isInsideFenceFast,
  LARGE_DOC_FAST_THRESHOLD,
  mergeIntervals,
  mergeVisibleWindows,
  scanPipeTablesInWindow,
  shouldUseFastSyntaxMode,
  unhydratedGaps,
  type DocScanCache,
} from './editor-fast-scan';
import {
  appendViewportAnchorHighlights,
  buildMathHighlight,
  collectPlacedAnchors,
  type PlacedAnchor,
} from './editor-anchor-decorations';

export {
  collectPlacedAnchors,
  getDocScanCache,
  hasGiantPipeTable,
  LARGE_DOC_FAST_THRESHOLD,
  mergeIntervals,
  shouldUseFastSyntaxMode,
  unhydratedGaps,
  type DocScanCache,
  type PlacedAnchor,
};

export const BLOCK_HYDRATE_THRESHOLD = 64_000;
export const BLOCK_HYDRATE_INITIAL = 24_000;
export const hydrateBlocksEffect = StateEffect.define<{ from: number; to: number }>();

const codeLine = Decoration.line({ class: 'md-code-line' });
const firstCodeLine = Decoration.line({ class: 'md-code-line-start' });
const lastCodeLine = Decoration.line({ class: 'md-code-line-end' });
const hiddenCodeFence = Decoration.replace({});
export const hiddenMarkdownMarker = Decoration.replace({});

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

function makeEditHelpers(input: EditorDecorationInput) {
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

function pushMathSourceTokens(result: DecorationRange<Decoration>[], formulaStart: number, value: string): void {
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

const blockMathPattern = /\\\[[\s\S]+?\\\]|(?<!\\)\$\$[\s\S]+?\$\$/g;

export function collectBlockRanges(
  input: EditorDecorationInput,
  winFrom: number,
  winTo: number,
): DecorationRange<Decoration>[] {
  const { state, mode, audioAutoplay, onNavigate, onImageContext } = input;
  const objects = state.field(attachmentField);
  const sourceMode = mode === 'source';
  const { tree, escapedFormula, head, inside, touches, within, inCode } = makeEditHelpers(input);
  const placed = collectPlacedAnchors(input);
  const result: DecorationRange<Decoration>[] = [];
  const replaced = new IntervalSet();
  const slice = state.doc.sliceString(winFrom, winTo);

  const addBlockRich = (
    from: number,
    to: number,
    type: RichWidget['type'],
    value: string,
    showSource = false,
    object?: AttachmentObject,
    quotePrefix?: RegExp,
  ) => {
    const relFrom = Math.max(0, from - winFrom),
      relTo = Math.min(slice.length, to - winFrom);
    const localSeg = slice.slice(relFrom, relTo);
    const idx = type === 'math' ? localSeg.indexOf(value) : 0;
    const formulaStart = type === 'math' ? from + (idx >= 0 ? idx : 0) : from;
    if (replaced.overlaps(from, to) || (type !== 'media' && (sourceMode || inCode(formulaStart)))) return;
    let math: RichWidget['math'];
    if (type === 'math') {
      const fence = value.startsWith('$$') || value.startsWith('\\') ? 2 : 1;
      let formula = value.slice(fence, -fence);
      if (quotePrefix)
        formula = formula
          .split('\n')
          .map((line, index) => (index ? line.replace(quotePrefix, '') : line))
          .join('\n');
      math = {
        from: formulaStart,
        leadOffset: formulaStart - from,
        block: true,
        formula,
        quoted: !!quotePrefix,
        editing: showSource,
        strong: false,
        indent: !quotePrefix ? countColumn(state.doc.sliceString(from, formulaStart), state.tabSize) : 0,
      };
    }
    if (showSource && math) {
      pushMathSourceTokens(result, formulaStart, value);
    }
    const highlight =
      math && !showSource ? buildMathHighlight(placed, formulaStart, formulaStart + value.length) : undefined;
    const widget = new RichWidget(
      type,
      value,
      onNavigate,
      !!audioAutoplay,
      onImageContext,
      object,
      type === 'media' && state.readOnly,
      math,
      highlight,
      type === 'markdown' ? from : undefined,
      !state.readOnly,
    );
    if (showSource) {
      replaced.add(from, to);
      result.push(Decoration.widget({ widget, block: true, side: 1 }).range(to));
      return;
    }
    result.push(Decoration.replace({ widget, block: true }).range(from, to));
    replaced.add(from, to);
  };

  if (!sourceMode && slice.includes('[!')) {
    for (const callout of quoteCallouts(state)) {
      if (callout.bodyTo < winFrom || callout.from > winTo) continue;
      if (replaced.overlaps(callout.from, callout.markerTo)) continue;
      const { from, markerTo, headerFrom, bodyFrom, bodyTo, fold } = callout;
      const showSource = inside(headerFrom, bodyFrom, true) || touches(from, markerTo);
      const collapsed = !!fold && (state.field(foldedCallouts).get(from) ?? fold === '-');
      result.push(Decoration.line({ class: 'md-callout-title' }).range(headerFrom));
      const widget = new QuoteCalloutMarker(callout, collapsed, showSource);
      if (showSource) {
        if (fold && bodyTo > bodyFrom) result.push(Decoration.widget({ widget, side: -1 }).range(from));
        result.push(Decoration.mark({ class: 'md-syntax-marker' }).range(from, markerTo));
      } else {
        result.push(Decoration.replace({ widget }).range(from, markerTo));
        replaced.add(from, markerTo);
      }
      if (collapsed && bodyTo > bodyFrom) {
        result.push(hiddenCalloutBody.range(bodyFrom, bodyTo));
        replaced.add(bodyFrom, bodyTo);
      }
    }
  }

  for (const object of objects) {
    if (object.at < winFrom || object.at >= winTo) continue;
    const line = state.doc.lineAt(object.at);
    if (line.text === attachmentCharacter) {
      addBlockRich(object.at, object.at + 1, 'media', '', false, object);
    }
  }

  if (!sourceMode) {
    if (tree && !input.bypassTableAst) {
      tree.iterate({
        from: winFrom,
        to: winTo,
        enter: node => {
          if (
            node.name === 'Table' &&
            node.from >= winFrom &&
            node.to <= winTo &&
            !replaced.overlaps(node.from, node.to)
          ) {
            const lineFrom = state.doc.lineAt(node.from).from;
            const quoteDepth = (state.doc.sliceString(lineFrom, node.from).match(/>/g) ?? []).length;
            const markdown = state.doc.sliceString(node.from, node.to);
            const quotePrefix = new RegExp('^(?:[ \\t]*>[ \\t]?){' + quoteDepth + '}', 'gm');
            addBlockRich(
              node.from,
              node.to,
              'markdown',
              quoteDepth ? markdown.replace(quotePrefix, '') : markdown,
              false,
            );
            return false;
          }
        },
      });
    } else if (slice.includes('|')) {
      for (const tbl of scanPipeTablesInWindow(state.doc, winFrom, winTo)) {
        if (!replaced.overlaps(tbl.from, tbl.to)) {
          addBlockRich(tbl.from, tbl.to, 'markdown', state.doc.sliceString(tbl.from, tbl.to), false);
        }
      }
    }
  }

  if (!sourceMode && (slice.includes('$$') || slice.includes('\\['))) {
    blockMathPattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = blockMathPattern.exec(slice)) !== null) {
      const raw = match[0];
      const from = winFrom + match.index;
      const to = from + raw.length;
      if (within(from, /^Link$/)) continue;
      const first = state.doc.lineAt(from);
      const leading = state.doc.sliceString(first.from, from);
      let quotePrefix: RegExp | undefined;
      if (/^[ \t]*(?:>[ \t]*)+$/.test(leading) && within(from, /^Blockquote$/)) {
        const depth = leading.match(/>/g)!.length;
        const prefix = new RegExp('^(?:[ \\t]*>[ \\t]?){' + depth + '}');
        if (
          raw
            .split('\n')
            .slice(1)
            .every(line => prefix.test(line))
        )
          quotePrefix = prefix;
      }
      const startsBlock = !leading.trim() || !!quotePrefix;
      const isBlock = startsBlock || raw.startsWith('$$') || raw.includes('\n');
      if (!isBlock) continue;
      const start = startsBlock ? first.from : from;
      const active = (inside(from, to, true) && !(escapedFormula === to && head === to)) || touches(from, to);
      addBlockRich(start, to, 'math', raw, active, undefined, quotePrefix);
    }
  }

  return result;
}

export interface BlockDecorationState {
  decos: DecorationSet;
  hydrated: Array<[number, number]>;
  totalLen: number;
}

export function buildBlockDecorations(input: EditorDecorationInput): DecorationSet {
  return Decoration.set(collectBlockRanges(input, 0, input.state.doc.length), true);
}

export function createBlockDecorationState(input: EditorDecorationInput): BlockDecorationState {
  const doc = input.state.doc;
  const totalLen = doc.length;
  if (totalLen <= BLOCK_HYDRATE_THRESHOLD) {
    return {
      decos: Decoration.set(collectBlockRanges(input, 0, totalLen), true),
      hydrated: totalLen > 0 ? [[0, totalLen]] : [],
      totalLen,
    };
  }
  const initEnd = alignBlockWindowEnd(doc, BLOCK_HYDRATE_INITIAL);
  return {
    decos: Decoration.set(collectBlockRanges(input, 0, initEnd), true),
    hydrated: initEnd > 0 ? [[0, initEnd]] : [],
    totalLen,
  };
}

export function updateBlockDecorationState(
  old: BlockDecorationState,
  tr: Transaction,
  input: EditorDecorationInput,
  forceFull: boolean,
): BlockDecorationState {
  const state = tr.state;
  const totalLen = state.doc.length;
  if (forceFull) {
    return createBlockDecorationState(input);
  }
  let decos = old.decos;
  let hydrated = tr.docChanged
    ? mergeIntervals(
        old.hydrated.map(([a, b]) => [tr.changes.mapPos(a, -1), tr.changes.mapPos(b, 1)] as [number, number]),
      )
    : old.hydrated;

  for (const effect of tr.effects) {
    if (effect.is(hydrateBlocksEffect)) {
      const reqFrom = Math.max(0, Math.min(totalLen, effect.value.from));
      const reqTo = Math.max(reqFrom, Math.min(totalLen, effect.value.to));
      const gaps = unhydratedGaps(hydrated, reqFrom, reqTo);
      for (const [gFrom, gTo] of gaps) {
        const [wFrom, wTo] = expandToBlockBoundary(state.doc, gFrom, gTo);
        if (wTo > wFrom) {
          const local = collectBlockRanges(input, wFrom, wTo);
          decos = decos.update({ filter: (f, t) => !(f < wTo && t > wFrom), add: local, sort: true });
          hydrated = mergeIntervals([...hydrated, [wFrom, wTo]]);
        }
      }
    }
  }

  if (!tr.docChanged && !tr.selection) {
    return { decos, hydrated, totalLen };
  }
  if (totalLen <= 50_000) {
    return { decos: buildBlockDecorations(input), hydrated: totalLen > 0 ? [[0, totalLen]] : [], totalLen };
  }
  if (tr.docChanged) {
    let dirtyFrom = totalLen,
      dirtyTo = 0;
    tr.changes.iterChangedRanges((_fA, _tA, fB, tB) => {
      if (fB < dirtyFrom) dirtyFrom = fB;
      if (tB > dirtyTo) dirtyTo = tB;
    });
    const mapped = decos.map(tr.changes);
    if (dirtyFrom > dirtyTo) return { decos: mapped, hydrated, totalLen };
    const [winFrom, winTo] = expandToBlockBoundary(state.doc, dirtyFrom, dirtyTo);
    if (winTo - winFrom > 200_000) return createBlockDecorationState(input);
    const local = collectBlockRanges(input, winFrom, winTo);
    return {
      decos: mapped.update({ filter: (f, t) => !(f < winTo && t > winFrom), add: local, sort: true }),
      hydrated: mergeIntervals([...hydrated, [winFrom, winTo]]),
      totalLen,
    };
  }
  const nextDecos = updateBlockDecorations(decos, tr, input, false);
  return { decos: nextDecos, hydrated, totalLen };
}

export function updateBlockDecorations(
  old: DecorationSet,
  tr: Transaction,
  input: EditorDecorationInput,
  forceFull: boolean,
): DecorationSet {
  const state = tr.state;
  if (forceFull || state.doc.length <= 50_000) {
    return buildBlockDecorations(input);
  }
  if (!tr.docChanged) {
    const prevSel = tr.startState.selection.main;
    const nextSel = state.selection.main;
    const touchesBlock = (selFrom: number, selTo: number) => {
      const lStart = state.doc.lineAt(Math.max(0, selFrom)).from;
      const lEnd = state.doc.lineAt(Math.min(state.doc.length, selTo)).to;
      let hit = false;
      old.between(lStart, lEnd, () => {
        hit = true;
        return false;
      });
      if (hit) return true;
      const seg = state.doc.sliceString(lStart, lEnd);
      return seg.includes('$$') || seg.includes('\\[') || seg.includes('[!');
    };
    if (!touchesBlock(prevSel.from, prevSel.to) && !touchesBlock(nextSel.from, nextSel.to)) {
      return old;
    }
    const [aFrom, aTo] = expandToBlockBoundary(state.doc, prevSel.from, prevSel.to);
    const [bFrom, bTo] = expandToBlockBoundary(state.doc, nextSel.from, nextSel.to);
    const winFrom = Math.min(aFrom, bFrom),
      winTo = Math.max(aTo, bTo);
    if (winTo - winFrom > 120_000) return buildBlockDecorations(input);
    const local = collectBlockRanges(input, winFrom, winTo);
    return old.update({ filter: (f, t) => !(f < winTo && t > winFrom), add: local, sort: true });
  }

  let dirtyFrom = state.doc.length,
    dirtyTo = 0;
  tr.changes.iterChangedRanges((_fA, _tA, fB, tB) => {
    if (fB < dirtyFrom) dirtyFrom = fB;
    if (tB > dirtyTo) dirtyTo = tB;
  });
  const mapped = old.map(tr.changes);
  if (dirtyFrom > dirtyTo) return mapped;
  const [winFrom, winTo] = expandToBlockBoundary(state.doc, dirtyFrom, dirtyTo);
  if (winTo - winFrom > 200_000) return buildBlockDecorations(input);
  const local = collectBlockRanges(input, winFrom, winTo);
  return mapped.update({ filter: (f, t) => !(f < winTo && t > winFrom), add: local, sort: true });
}

export function buildViewportDecorations(
  input: EditorDecorationInput,
  visibleRanges: readonly { from: number; to: number }[],
  blockDecos: DecorationSet,
): DecorationSet {
  const { state, mode, audioAutoplay, onNavigate, onImageContext } = input;
  const windows = mergeVisibleWindows(state.doc, visibleRanges);
  if (!windows.length) return Decoration.none;

  const objects = state.field(attachmentField);
  const sourceMode = mode === 'source';
  const { tree, escapedFormula, head, inside, touches, within, inCode } = makeEditHelpers(input);
  const selectedMarker = touches;
  const placed = collectPlacedAnchors(input);
  const result: DecorationRange<Decoration>[] = [];

  for (const [winFrom, winTo] of windows) {
    const slice = state.doc.sliceString(winFrom, winTo);
    const replaced = new IntervalSet();
    const renderedMath: Array<[number, number]> = [];
    const listMarkerLines = new Set<number>();
    const quoteDepths = new Map<number, number>();

    blockDecos.between(winFrom, winTo, (f, t, value) => {
      if (value.spec.widget || value === hiddenCalloutBody) {
        replaced.add(f, t);
        if (value.spec.widget instanceof RichWidget && value.spec.widget.math && !value.spec.widget.math.editing) {
          renderedMath.push([f, t]);
        }
      }
    });

    const addInlineRich = (
      from: number,
      to: number,
      type: RichWidget['type'],
      value: string,
      showSource = false,
      object?: AttachmentObject,
    ) => {
      if (replaced.overlaps(from, to) || (type !== 'media' && (sourceMode || inCode(from)))) return;
      let math: RichWidget['math'];
      if (type === 'math') {
        const fence = value.startsWith('$$') || value.startsWith('\\') ? 2 : 1;
        const formula = value.slice(fence, -fence);
        math = {
          from,
          leadOffset: 0,
          block: false,
          formula,
          quoted: false,
          editing: showSource,
          strong: within(from, /^StrongEmphasis$/),
          indent: 0,
        };
      }
      if (showSource) {
        if (math) pushMathSourceTokens(result, from, value);
        replaced.add(from, to);
        return;
      }
      const highlight = math ? buildMathHighlight(placed, from, to) : undefined;
      const widget = new RichWidget(
        type,
        value,
        onNavigate,
        !!audioAutoplay,
        onImageContext,
        object,
        type === 'media' && state.readOnly,
        math,
        highlight,
        undefined,
        !state.readOnly,
      );
      result.push(Decoration.replace({ widget }).range(from, to));
      replaced.add(from, to);
      if (math) renderedMath.push([from, to]);
    };

    for (const object of objects) {
      if (object.at < winFrom || object.at >= winTo) continue;
      const line = state.doc.lineAt(object.at);
      if (line.text !== attachmentCharacter) {
        addInlineRich(object.at, object.at + 1, 'media', '', false, object);
      }
    }

    if (!sourceMode && slice.includes('![')) {
      const externalImagePattern =
        /!\[([^\]]*)\]\((?:<((?:https?:\/\/|data:image\/)[^>\s]+)>|((?:https?:\/\/|data:image\/)(?:[^()\s]|\([^()\s]*\))+))\)/gi;
      for (const match of slice.matchAll(externalImagePattern)) {
        const raw = match[0];
        const from = winFrom + match.index!;
        const to = from + raw.length;
        if (replaced.overlaps(from, to) || inCode(from)) continue;
        if (inside(from, to, true) || touches(from, to)) continue;
        addInlineRich(from, to, 'external-image', raw);
      }
    }

    if (!sourceMode && (slice.includes('$') || slice.includes('\\(') || slice.includes('\\['))) {
      for (const match of formulaMatches(slice)) {
        const raw = match[0];
        const from = winFrom + match.index!;
        const to = from + raw.length;
        if (raw.includes('\n') || raw.startsWith('$$')) continue;
        if (replaced.overlaps(from, to) || within(from, /^Link$/)) continue;
        const active = (inside(from, to, true) && !(escapedFormula === to && head === to)) || touches(from, to);
        addInlineRich(from, to, 'math', raw, active);
      }
    }

    if (tree) {
      tree.iterate({
        from: winFrom,
        to: winTo,
        enter: node => {
          const headingMatch = /^(?:ATXHeading|SetextHeading)([1-6])$/.exec(node.name);
          if (headingMatch && !replaced.overlaps(node.from, node.to)) {
            const line = state.doc.lineAt(node.from);
            const selected = state.selection.ranges.some(
              range => !range.empty && range.from < line.to && range.to > line.from,
            );
            const control = sourceMode
              ? null
              : headingFoldControl(state, { from: node.from, to: node.to, level: Number(headingMatch[1]), label: '' });
            const classes =
              'md-heading-line md-heading-line-' +
              headingMatch[1] +
              (selected ? ' md-heading-selected' : '') +
              (control?.folded ? ' md-heading-folded' : '');
            result.push(Decoration.line({ class: classes }).range(line.from));
            if (control) result.push(Decoration.widget({ widget: control, side: -1 }).range(line.from));
          }
          if (sourceMode) return;
          if (
            node.name === 'Escape' &&
            !replaced.overlaps(node.from, node.to) &&
            state.doc.sliceString(node.from, node.from + 1) === '\\'
          ) {
            const show = inside(node.from, node.to, true) || touches(node.from, node.to);
            result.push(
              (show ? Decoration.mark({ class: 'md-syntax-marker' }) : hiddenMarkdownMarker).range(
                node.from,
                node.from + 1,
              ),
            );
          }
          if (
            node.name === 'HorizontalRule' &&
            !inside(node.from, node.to, true) &&
            !selectedMarker(node.from, node.to) &&
            !replaced.overlaps(node.from, node.to)
          ) {
            result.push(
              Decoration.line({ class: 'md-rule' }).range(state.doc.lineAt(node.from).from),
              Decoration.replace({}).range(node.from, node.to),
            );
            return false;
          }
          if (node.name === 'Blockquote') {
            const first = state.doc.lineAt(Math.max(node.from, winFrom)),
              last = state.doc.lineAt(Math.min(node.to, winTo));
            for (let line = first.number; line <= last.number; line++)
              quoteDepths.set(line, (quoteDepths.get(line) ?? 0) + 1);
          }
          if (node.name === 'FencedCode') {
            const block = node.node;
            const [opening, closing] = block.getChildren('CodeMark');
            if (!opening) return false;
            const first = state.doc.lineAt(opening.from),
              last = state.doc.lineAt(block.to);
            const visFirst = Math.max(first.number, state.doc.lineAt(winFrom).number);
            const visLast = Math.min(last.number, state.doc.lineAt(winTo).number);
            for (let number = visFirst; number <= visLast; number++) {
              result.push(codeLine.range(state.doc.line(number).from));
            }
            if (first.from >= winFrom && first.from <= winTo) result.push(firstCodeLine.range(first.from));
            if (last.from >= winFrom && last.from <= winTo) result.push(lastCodeLine.range(last.from));
            const active =
              inside(first.from, last.to, true) ||
              selectedMarker(opening.from, first.to) ||
              (!!closing && selectedMarker(closing.from, last.to));
            if (!active) {
              if (opening.from >= winFrom && first.to <= winTo) {
                result.push(hiddenCodeFence.range(opening.from, first.to));
                const code = block
                  .getChildren('CodeText')
                  .map(part => state.doc.sliceString(part.from, part.to))
                  .join('');
                const info = block.getChild('CodeInfo');
                const language = info ? state.doc.sliceString(info.from, info.to).split(/\s+/, 1)[0] : '';
                result.push(Decoration.widget({ widget: new CodeBlockCopy(code, language), side: 1 }).range(first.to));
              }
              if (closing && closing.from >= winFrom && last.to <= winTo) {
                result.push(hiddenCodeFence.range(closing.from, last.to));
              }
            }
            return false;
          }
          if (node.name === 'Table' && replaced.hasExact(node.from, node.to)) return false;
          if (node.name === 'Link') {
            const markers = node.node.getChildren('LinkMark');
            const [open, close, paren] = markers;
            const target = node.node.getChild('URL');
            if (open && close && paren && target) {
              const rawLink = state.doc.sliceString(node.from, node.to);
              if (rawLink.includes('\n')) {
                result.push(Decoration.mark({ class: 'plain-bracket-text' }).range(node.from, node.to));
                return false;
              }
              const address = state.doc
                .sliceString(target.from, target.to)
                .replace(/^<|>$/g, '')
                .replace(/\\([()])/g, '$1');
              const url = externalUrl(address);
              if (url && open.to < close.from && !replaced.overlaps(node.from, node.to)) {
                const showLinkSource =
                  inside(node.from, node.to) ||
                  markers.some(mark => selectedMarker(mark.from, mark.to)) ||
                  selectedMarker(close.from, node.to);
                result.push(
                  Decoration.mark({
                    class: showLinkSource ? 'md-editor-link' : 'md-editor-link md-editor-link-preview',
                    attributes: { 'data-editor-link': url },
                  }).range(open.to, close.from),
                );
                if (!showLinkSource)
                  result.push(
                    hiddenMarkdownMarker.range(open.from, open.to),
                    hiddenMarkdownMarker.range(close.from, node.to),
                  );
              }
            }
          }
          if (
            node.name === 'Link' &&
            !node.node.getChild('URL') &&
            !replaced.overlaps(node.from, node.to) &&
            state.doc.sliceString(node.to, node.to + 1) !== '('
          ) {
            result.push(Decoration.mark({ class: 'plain-bracket-text' }).range(node.from, node.to));
          }
          if (node.name === 'InlineCode' && !replaced.overlaps(node.from, node.to)) {
            result.push(Decoration.mark({ class: 'md-inline-code' }).range(node.from, node.to));
          }
          if (node.name === 'Highlight' && !replaced.overlaps(node.from, node.to)) {
            result.push(Decoration.mark({ class: 'md-highlight' }).range(node.from, node.to));
          }
          if (node.name === 'Task') {
            const marker = node.node.getChild('TaskMarker'),
              bullet = node.node.parent?.getChild('ListMark');
            if (
              marker &&
              bullet &&
              !replaced.overlaps(bullet.from, marker.to) &&
              !inside(bullet.from, marker.to, true) &&
              !selectedMarker(bullet.from, marker.to)
            ) {
              const checked = /x/i.test(state.doc.sliceString(marker.from + 1, marker.from + 2));
              const widget = new TaskCheckbox(marker.from, checked, state.readOnly);
              result.push(Decoration.replace({ widget }).range(bullet.from, marker.to));
              if (checked && marker.to < node.to)
                result.push(Decoration.mark({ class: 'md-task-done' }).range(marker.to, node.to));
            }
          }
          if (node.name === 'ListMark') {
            listMarkerLines.add(state.doc.lineAt(node.from).from);
            const item = node.node.parent;
            if (
              item?.parent?.name === 'BulletList' &&
              !item.getChild('Task') &&
              !replaced.overlaps(node.from, node.to) &&
              !inside(node.from, node.to, true) &&
              !selectedMarker(node.from, node.to)
            ) {
              result.push(Decoration.mark({ class: 'md-list-bullet' }).range(node.from, node.to));
            }
          }
          if (
            ['HeaderMark', 'EmphasisMark', 'CodeMark', 'HighlightMark', 'StrikethroughMark', 'QuoteMark'].includes(
              node.name,
            ) &&
            !replaced.overlaps(node.from, node.to)
          ) {
            const parent = node.node.parent || node.node;
            let end = node.to;
            if (
              (node.name === 'HeaderMark' || node.name === 'QuoteMark') &&
              state.doc.sliceString(end, end + 1) === ' '
            )
              end++;
            const line = state.doc.lineAt(node.from);
            const show =
              (inside(parent.from, parent.to, true) && head >= line.from && head <= line.to) ||
              touches(Math.max(parent.from, line.from), Math.min(parent.to, line.to));
            const markerClass = node.name === 'QuoteMark' ? 'md-syntax-marker md-quote-marker' : 'md-syntax-marker';
            result.push((show ? Decoration.mark({ class: markerClass }) : hiddenMarkdownMarker).range(node.from, end));
          }
        },
      });
    } else if (!sourceMode) {
      appendFastViewportMarkdown(
        state,
        winFrom,
        winTo,
        replaced,
        inside,
        touches,
        quoteDepths,
        codeLine,
        hiddenMarkdownMarker,
        result,
      );
    }

    for (const [number, depth] of quoteDepths) {
      const line = state.doc.line(number);
      const showQuoteSource = inside(line.from, line.to, true) || touches(line.from, line.to);
      result.push(
        Decoration.line({
          class: 'md-quote' + (showQuoteSource ? ' md-quote-source' : ''),
          attributes: { style: '--md-quote-depth:' + depth },
        }).range(line.from),
      );
    }

    if (slice.includes('[')) {
      for (const match of slice.matchAll(/\[(?:\.\.\.|…)\]/g)) {
        const from = winFrom + match.index!;
        const to = from + match[0].length;
        if (!replaced.overlaps(from, to) && !inCode(from)) {
          result.push(Decoration.mark({ class: 'plain-cloze-placeholder' }).range(from, to));
        }
      }
    }

    const startLineNum = state.doc.lineAt(winFrom).number;
    const endLineNum = state.doc.lineAt(winTo).number;
    for (let num = startLineNum; num <= endLineNum; num++) {
      const line = state.doc.line(num);
      const leading = /^[ \t]+/.exec(line.text)?.[0];
      if (leading && !replaced.overlaps(line.from, line.from + 1)) {
        const columns = countColumn(leading, state.tabSize);
        const lastGuide = lastIndentGuideColumn(columns);
        result.push(
          Decoration.line({
            class:
              lastGuide >= 0 && !listMarkerLines.has(line.from) ? 'md-indent-guide md-wrap-indent' : 'md-wrap-indent',
            attributes: { style: '--md-indent-size:' + columns + ';--md-guide-last-column:' + lastGuide },
          }).range(line.from),
        );
      }
    }

    appendViewportAnchorHighlights(state.doc, placed, renderedMath, winFrom, winTo, result);
  }

  return Decoration.set(result, true);
}

export function buildEditorDecorations(input: EditorDecorationInput): DecorationSet {
  const blocks = buildBlockDecorations(input);
  const inline = buildViewportDecorations(input, [{ from: 0, to: input.state.doc.length }], blocks);
  const combined: DecorationRange<Decoration>[] = [];
  blocks.between(0, input.state.doc.length, (from, to, value) => {
    combined.push(value.range(from, to));
  });
  inline.between(0, input.state.doc.length, (from, to, value) => {
    combined.push(value.range(from, to));
  });
  return Decoration.set(combined, true);
}
