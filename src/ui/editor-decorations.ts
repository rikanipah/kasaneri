import { countColumn, type EditorState, type Range as DecorationRange, type StateField, type Text } from '@codemirror/state';
import { Decoration, type DecorationSet } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import { anchorSpans } from '../content/anchors';
import { attachmentCharacter, documentOffset, projectDocument, type AttachmentObject } from '../core/attachment-document';
import type { Anchor, HighlightVisibility } from '../core/model';
import { externalUrl, TaskCheckbox, CodeBlockCopy, RichWidget, lastIndentGuideColumn, type AttachmentTarget } from './editor-widgets';
import { formulaMatches } from './editor-markdown';
import { editorHeadings, headingFoldControl } from './editor-headings';
import { foldedCallouts, hiddenCalloutBody, quoteCallouts, QuoteCalloutMarker } from './editor-quotes';
import { attachmentField } from './editor-attachments';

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
}

export interface DocScanCache {
  text: string;
  formulas: ReadonlyArray<{ from: number; to: number; raw: string }>;
  clozes: ReadonlyArray<{ from: number; to: number }>;
  indents: ReadonlyArray<{ lineStart: number; leading: string }>;
}

const docScanCache = new WeakMap<Text, DocScanCache>();

export function getDocScanCache(doc: Text): DocScanCache {
  let cached = docScanCache.get(doc);
  if (cached) return cached;
  const text = doc.toString();
  const formulas = [...formulaMatches(text)].map(match => ({
    from: match.index!,
    to: match.index! + match[0].length,
    raw: match[0],
  }));
  const clozes = [...text.matchAll(/\[(?:\.\.\.|…)\]/g)].map(match => ({
    from: match.index!,
    to: match.index! + match[0].length,
  }));
  const indents: Array<{ lineStart: number; leading: string }> = [];
  let lineStart = 0;
  for (const line of doc.iterLines()) {
    const leading = /^[ \t]+/.exec(line)?.[0];
    if (leading) indents.push({ lineStart, leading });
    lineStart += line.length + 1;
  }
  cached = { text, formulas, clozes, indents };
  docScanCache.set(doc, cached);
  return cached;
}

export function buildEditorDecorations(input: EditorDecorationInput): DecorationSet {
  const { state, mode, section, anchors, highlights, audioAutoplay, mousePress, focusedField, escapedFormulaField, anchorMap, onNavigate, onImageContext } = input;
  const scan = getDocScanCache(state.doc);
  const text = scan.text, objects = state.field(attachmentField);
  const tree = syntaxTree(state);
  const sourceMode = mode === 'source';

  const displayState = mousePress?.doc === state.doc ? mousePress : state;
  const editing = !state.readOnly && displayState.field(focusedField);
  const escapedFormula = displayState.field(escapedFormulaField);
  const displayedSelection = displayState.selection.main;
  const head = displayedSelection.head;
  const inside = (from: number, to: number, includeStart = false) => editing && displayedSelection.empty && (includeStart ? head >= from : head > from) && head <= to;
  const touches = (from: number, to: number) => editing && !displayedSelection.empty && displayedSelection.from < to && displayedSelection.to > from;
  const selectedMarker = touches;
  const result: DecorationRange<Decoration>[] = [];
  const replaced: Array<[number, number]> = [];
  const renderedMath: Array<[number, number]> = [];
  const listMarkerLines = new Set<number>();
  const quoteDepths = new Map<number, number>();
  const overlaps = (from: number, to: number) => replaced.some(([a, b]) => from < b && to > a);
  const within = (position: number, names: RegExp) => {
    for (let syntax = tree.resolveInner(position, 1); syntax.parent; syntax = syntax.parent) {
      if (names.test(syntax.name)) return true;
    }
    return false;
  };
  const inCode = (position: number) => within(position, /Code|HTMLBlock/);
  const source = anchors.length ? projectDocument({ text, objects }) : text;
  const placed: Array<{ anchor: Anchor; type: string; from: number; to: number }> = [];
  for (const anchor of anchors) {
    if ((anchor.section ?? 'question') !== section) continue;
    const type = anchor.highlight || 'extract';
    if (highlights?.[type] === false) continue;

    const live = anchor.nodeId ? anchorMap(anchor).get(anchor.nodeId) : undefined;
    const spans = live ?? anchorSpans(source, anchor);
    for (const span of spans) {
      try {
        const from = documentOffset(objects, span.start), to = documentOffset(objects, span.end, true);
        if (to > from && to <= text.length) placed.push({ anchor, type, from, to });
      } catch {}
    }
  }
  const addRich = (from: number, to: number, type: RichWidget['type'], value: string, block = false, showSource = false, object?: AttachmentObject, quotePrefix?: RegExp) => {
    const formulaStart = type === 'math' ? from + text.slice(from, to).indexOf(value) : from;
    if (overlaps(from, to) || (type !== 'media' && (sourceMode || inCode(formulaStart)))) return;
    let math: RichWidget['math'];
    if (type === 'math') {
      const fence = value.startsWith('$$') || value.startsWith('\\') ? 2 : 1;
      let formula = value.slice(fence, -fence);
      if (quotePrefix) formula = formula.split('\n').map((line, index) => index ? line.replace(quotePrefix, '') : line).join('\n');
      math = {
        from: formulaStart, block, formula, quoted: !!quotePrefix, editing: showSource,
        strong: !block && within(formulaStart, /^StrongEmphasis$/),
        indent: block && !quotePrefix ? countColumn(text.slice(from, formulaStart), state.tabSize) : 0,
      };
    }
    if (showSource) {
      if (math) {
        result.push(Decoration.mark({ class: 'math-source' }).range(formulaStart, formulaStart + value.length));
        for (const token of value.matchAll(/\\[A-Za-z]+|\\[()[\]]|\$\$?|[{}]|\d+(?:\.\d+)?/g)) {
          const tokenText = token[0], className = /^\\[A-Za-z]/.test(tokenText) ? 'math-command' : /^\d/.test(tokenText) ? 'math-number' : /[{}]/.test(tokenText) ? 'math-brace' : 'md-syntax-marker';
          result.push(Decoration.mark({ class: className }).range(math.from + token.index!, math.from + token.index! + tokenText.length));
        }
      }
      if (!math?.block) { replaced.push([from, to]); return; }
    }
    const highlighted = math && !showSource ? placed.filter(anchor => anchor.from < formulaStart + value.length && anchor.to > formulaStart) : [];
    const highlight = highlighted.length ? {
      types: highlighted.map(entry => entry.type),
      ids: highlighted.filter(entry => entry.type !== 'prerequisite').flatMap(entry => entry.anchor.nodeId ?? []).join(' '),
      prerequisiteIds: highlighted.filter(entry => entry.type === 'prerequisite').flatMap(entry => entry.anchor.nodeId ?? []).join(' '),
    } : undefined;
    const widget = new RichWidget(type, value, onNavigate, !!audioAutoplay,
      onImageContext, object, type === 'media' && state.readOnly, math, highlight, type === 'markdown' ? from : undefined,
      !state.readOnly);
    if (showSource) {
      replaced.push([from, to]);
      result.push(Decoration.widget({ widget, block: true, side: 1 }).range(to));
      return;
    }
    result.push(Decoration.replace({ widget, block }).range(from, to));
    replaced.push([from, to]);
    if (math) renderedMath.push([from, to]);
  };
  if (!sourceMode) for (const callout of quoteCallouts(state)) {
    if (overlaps(callout.from, callout.markerTo)) continue;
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
      replaced.push([from, markerTo]);
    }
    if (collapsed && bodyTo > bodyFrom) {
      result.push(hiddenCalloutBody.range(bodyFrom, bodyTo));
      replaced.push([bodyFrom, bodyTo]);
    }
  }
  for (const object of objects) {
    const { at } = object, line = state.doc.lineAt(at), block = line.text === attachmentCharacter;
    addRich(at, at + 1, 'media', '', block, false, object);
  }
  if (!sourceMode) tree.iterate({
    enter: node => {
      if (node.name === 'Table' && !overlaps(node.from, node.to)) {
        const quoteDepth = (text.slice(state.doc.lineAt(node.from).from, node.from).match(/>/g) ?? []).length;
        const markdown = text.slice(node.from, node.to);
        const quotePrefix = new RegExp('^(?:[ \\t]*>[ \\t]?){' + quoteDepth + '}', 'gm');
        addRich(node.from, node.to, 'markdown', quoteDepth ? markdown.replace(quotePrefix, '') : markdown, true);
        return false;
      }
    },
  });
  for (const { from, to, raw } of scan.formulas) {
    if (within(from, /^Link$/)) continue;
    const first = state.doc.lineAt(from);
    const display = raw.startsWith('$$') || raw.startsWith('\\[');
    const leading = text.slice(first.from, from);
    let quotePrefix: RegExp | undefined;
    if (display && /^[ \t]*(?:>[ \t]*)+$/.test(leading) && within(from, /^Blockquote$/)) {
      const depth = leading.match(/>/g)!.length;
      const prefix = new RegExp('^(?:[ \\t]*>[ \\t]?){' + depth + '}');
      if (raw.split('\n').slice(1).every(line => prefix.test(line))) quotePrefix = prefix;
    }
    const startsBlock = display && (!leading.trim() || !!quotePrefix);
    const block = startsBlock || raw.startsWith('$$');
    const start = startsBlock ? first.from : from;
    const active = (inside(from, to, true) && !(escapedFormula === to && head === to)) || touches(from, to);
    addRich(start, to, 'math', raw, block, active, undefined, quotePrefix);
  }
  for (const heading of editorHeadings(state)) {
    const line = state.doc.lineAt(heading.from);
    const selected = state.selection.ranges.some(range => !range.empty && range.from < line.to && range.to > line.from);
    const control = sourceMode ? null : headingFoldControl(state, heading);
    const classes = 'md-heading-line md-heading-line-' + heading.level + (selected ? ' md-heading-selected' : '')
      + (control?.folded ? ' md-heading-folded' : '');
    result.push(Decoration.line({ class: classes }).range(line.from));
    if (control) result.push(Decoration.widget({ widget: control, side: -1 }).range(line.from));
  }
  if (!sourceMode) tree.iterate({
    enter: node => {
      if (node.name === 'Escape' && !overlaps(node.from, node.to) && text[node.from] === '\\') {
        const show = inside(node.from, node.to, true) || touches(node.from, node.to);
        result.push((show ? Decoration.mark({ class: 'md-syntax-marker' }) : hiddenMarkdownMarker).range(node.from, node.from + 1));
      }
      if (node.name === 'HorizontalRule' && !inside(node.from, node.to, true) && !selectedMarker(node.from, node.to) && !overlaps(node.from, node.to)) {
        result.push(Decoration.line({ class: 'md-rule' }).range(state.doc.lineAt(node.from).from), Decoration.replace({}).range(node.from, node.to));
        return false;
      }
      if (node.name === 'Blockquote') {
        const first = state.doc.lineAt(node.from), last = state.doc.lineAt(node.to);
        for (let line = first.number; line <= last.number; line++) quoteDepths.set(line, (quoteDepths.get(line) ?? 0) + 1);
      }
      if (node.name === 'FencedCode') {
        const block = node.node;
        const [opening, closing] = block.getChildren('CodeMark');
        if (!opening) return false;
        const first = state.doc.lineAt(opening.from), last = state.doc.lineAt(block.to);
        for (let number = first.number; number <= last.number; number++) {
          result.push(codeLine.range(state.doc.line(number).from));
        }
        result.push(firstCodeLine.range(first.from), lastCodeLine.range(last.from));
        const active = inside(first.from, last.to, true) || selectedMarker(opening.from, first.to) ||
          (!!closing && selectedMarker(closing.from, last.to));
        if (!active) {
          result.push(hiddenCodeFence.range(opening.from, first.to));
          if (closing) result.push(hiddenCodeFence.range(closing.from, last.to));
          const code = block.getChildren('CodeText').map(part => text.slice(part.from, part.to)).join('');
          const info = block.getChild('CodeInfo');
          const language = info ? text.slice(info.from, info.to).split(/\s+/, 1)[0] : '';
          result.push(Decoration.widget({ widget: new CodeBlockCopy(code, language), side: 1 }).range(first.to));
        }
        return false;
      }
      if (node.name === 'Table' && replaced.some(([from, to]) => from === node.from && to === node.to)) return false;
      if (node.name === 'Link') {
        const markers = node.node.getChildren('LinkMark');
        const [open, close, paren] = markers;
        const target = node.node.getChild('URL');
        if (open && close && paren && target) {
          if (text.slice(node.from, node.to).includes('\n')) {
            result.push(Decoration.mark({ class: 'plain-bracket-text' }).range(node.from, node.to));
            return false;
          }
          const address = text.slice(target.from, target.to).replace(/^<|>$/g, '').replace(/\\([()])/g, '$1');
          const url = externalUrl(address);
          if (url && open.to < close.from && !overlaps(node.from, node.to)) {
            const showLinkSource = inside(node.from, node.to) || markers.some(mark => selectedMarker(mark.from, mark.to)) || selectedMarker(close.from, node.to);
            result.push(Decoration.mark({
              class: showLinkSource ? 'md-editor-link' : 'md-editor-link md-editor-link-preview',
              attributes: { 'data-editor-link': url },
            }).range(open.to, close.from));
            if (!showLinkSource) result.push(hiddenMarkdownMarker.range(open.from, open.to), hiddenMarkdownMarker.range(close.from, node.to));
          }
        }
      }
      if (node.name === 'Link' && !node.node.getChild('URL') && !overlaps(node.from, node.to) && text[node.to] !== '(') {
        result.push(Decoration.mark({ class: 'plain-bracket-text' }).range(node.from, node.to));
      }
      if (node.name === 'InlineCode' && !overlaps(node.from, node.to)) {
        result.push(Decoration.mark({ class: 'md-inline-code' }).range(node.from, node.to));
      }
      if (node.name === 'Highlight' && !overlaps(node.from, node.to)) {
        result.push(Decoration.mark({ class: 'md-highlight' }).range(node.from, node.to));
      }
      if (node.name === 'Task') {
        const marker = node.node.getChild('TaskMarker'), bullet = node.node.parent?.getChild('ListMark');
        if (marker && bullet && !overlaps(bullet.from, marker.to) && !inside(bullet.from, marker.to, true) && !selectedMarker(bullet.from, marker.to)) {
          const checked = /x/i.test(text[marker.from + 1]);
          const widget = new TaskCheckbox(marker.from, checked, state.readOnly);
          result.push(Decoration.replace({ widget }).range(bullet.from, marker.to));
          if (checked && marker.to < node.to) result.push(Decoration.mark({ class: 'md-task-done' }).range(marker.to, node.to));
        }
      }
      if (node.name === 'ListMark') {
        listMarkerLines.add(state.doc.lineAt(node.from).from);
        const item = node.node.parent;
        if (item?.parent?.name === 'BulletList' && !item.getChild('Task') && !overlaps(node.from, node.to) &&
          !inside(node.from, node.to, true) && !selectedMarker(node.from, node.to)) {
          result.push(Decoration.mark({ class: 'md-list-bullet' }).range(node.from, node.to));
        }
      }
      if (['HeaderMark', 'EmphasisMark', 'CodeMark', 'HighlightMark', 'StrikethroughMark', 'QuoteMark'].includes(node.name) && !overlaps(node.from, node.to)) {
        const parent = node.node.parent || node.node;
        let end = node.to;
        if ((node.name === 'HeaderMark' || node.name === 'QuoteMark') && text[end] === ' ') end++;
        const line = state.doc.lineAt(node.from);
        const show = inside(parent.from, parent.to, true) && head >= line.from && head <= line.to ||
          touches(Math.max(parent.from, line.from), Math.min(parent.to, line.to));
        const markerClass = node.name === 'QuoteMark' ? 'md-syntax-marker md-quote-marker' : 'md-syntax-marker';
        result.push((show ? Decoration.mark({ class: markerClass }) : hiddenMarkdownMarker).range(node.from, end));
      }
    },
  });
  for (const [number, depth] of quoteDepths) {
    const line = state.doc.line(number);
    const showQuoteSource = inside(line.from, line.to, true) || touches(line.from, line.to);
    result.push(Decoration.line({
      class: 'md-quote' + (showQuoteSource ? ' md-quote-source' : ''),
      attributes: { style: '--md-quote-depth:' + depth },
    }).range(line.from));
  }
  for (const { from, to } of scan.clozes) {
    if (!overlaps(from, to) && !inCode(from)) result.push(Decoration.mark({ class: 'plain-cloze-placeholder' }).range(from, to));
  }
  for (const { lineStart, leading } of scan.indents) {
    if (!overlaps(lineStart, lineStart + 1)) {
      const columns = countColumn(leading, state.tabSize);
      const lastGuide = lastIndentGuideColumn(columns);
      result.push(Decoration.line({
        class: lastGuide >= 0 && !listMarkerLines.has(lineStart) ? 'md-indent-guide md-wrap-indent' : 'md-wrap-indent',
        attributes: { style: '--md-indent-size:' + columns + ';--md-guide-last-column:' + lastGuide },
      }).range(lineStart));
    }
  }
  for (const { anchor, type, from, to } of placed) {
    const mark = Decoration.mark({
      class: 'irtree-extracted irtree-extracted-' + type,
      attributes: anchor.nodeId ? { [type === 'prerequisite' ? 'data-prerequisite-nodes' : 'data-anchor-node']: anchor.nodeId } : undefined,
    });
    let mathIndex = 0;
    for (let line = state.doc.lineAt(from); line.from < to; line = state.doc.line(line.number + 1)) {
      const start = Math.max(from, line.from), slice = text.slice(start, Math.min(to, line.to));
      const nonblank = slice.trim();
      if (nonblank) {
        let cursor = start + slice.length - slice.trimStart().length;
        const end = cursor + nonblank.length;
        while (mathIndex < renderedMath.length && renderedMath[mathIndex][0] < end) {
          const [mathFrom, mathTo] = renderedMath[mathIndex];
          if (mathFrom > cursor) result.push(mark.range(cursor, mathFrom));
          cursor = Math.max(cursor, mathTo);
          if (mathTo > end) break;
          mathIndex++;
        }
        if (cursor < end) result.push(mark.range(cursor, end));
      }
      if (line.to >= to) break;
    }
  }
  return Decoration.set(result, true);
}
