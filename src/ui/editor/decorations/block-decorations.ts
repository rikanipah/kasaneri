/** 块级装饰区间收集：callout/附件/表格/块级公式的替换式渲染。 */
import { countColumn, type Range as DecorationRange } from '@codemirror/state';
import { Decoration } from '@codemirror/view';
import { attachmentCharacter, type AttachmentObject } from '../../../core/attachment-document';
import { RichWidget } from '../widgets';
import { quoteCallouts, QuoteCalloutMarker, hiddenCalloutBody, foldedCallouts } from '../quotes';
import { attachmentField } from '../attachments';
import { parseGrid } from '../widgets/table-enhanced';
import { blockParagraphPosition } from '../block-paragraph';
import { EDITABLE_TABLE_LINES } from '../widgets/table-source';
import { scanPipeTablesInWindow, IntervalSet } from './fast-scan';
import { buildWidgetHighlight, collectPlacedAnchors } from './anchor-decorations';
import { type EditorDecorationInput, makeEditHelpers, pushMathSourceTokens } from './decoration-input';

/** 块级公式匹配模式（块级收集与块级公式高亮共用）。 */
export const blockMathPattern = /\\\[[\s\S]+?\\\]|(?<!\\)\$\$[\s\S]+?\$\$/g;

/** 收集 [from, to) 窗口内的块级装饰区间（callout/表格/块级公式/附件行）。 */
export function collectBlockRanges(
  input: EditorDecorationInput,
  winFrom: number,
  winTo: number,
): DecorationRange<Decoration>[] {
  const { state, mode, audioAutoplay, onNavigate, onImageContext } = input;
  const objects = state.field(attachmentField);
  const sourceMode = mode === 'source';
  const { tree, escapedFormula, head, inside, touches, within, inCode } = makeEditHelpers(input);
  const partialTable = (from: number, to: number) =>
    touches(from, to) && (state.selection.main.from > from || state.selection.main.to < to);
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
    editable = type !== 'markdown',
    managedTable = false,
  ) => {
    const relFrom = Math.max(0, from - winFrom),
      relTo = Math.min(slice.length, to - winFrom);
    const localSeg = slice.slice(relFrom, relTo);
    const idx = type === 'math' ? localSeg.indexOf(value) : 0;
    const formulaStart = type === 'math' ? from + (idx >= 0 ? idx : 0) : from;
    if (replaced.overlaps(from, to) || (type !== 'media' && (sourceMode || (!managedTable && inCode(formulaStart)))))
      return;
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
      type === 'markdown'
        ? buildWidgetHighlight(placed, from, to, 'table')
        : math && !showSource
          ? buildWidgetHighlight(placed, formulaStart, formulaStart + value.length)
          : undefined;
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
      editable && !state.readOnly,
    );
    if (showSource) {
      replaced.add(from, to);
      result.push(Decoration.widget({ widget, block: true, side: 1 }).range(to));
      return;
    }
    const paragraphEdges = (type === 'markdown' || type === 'media') && widget.editable;
    result.push(
      Decoration.replace({
        widget,
        block: true,
        inclusiveStart: !paragraphEdges || blockParagraphPosition(state, from, -1) !== from,
        inclusiveEnd: !paragraphEdges || blockParagraphPosition(state, to, 1) !== to,
      }).range(from, to),
    );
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
            (node.name === 'Table' ||
              (node.name === 'HTMLBlock' &&
                node.node.parent?.name === 'Document' &&
                !!parseGrid(state.sliceDoc(node.from, node.to)))) &&
            node.from >= winFrom &&
            node.to <= winTo &&
            !replaced.overlaps(node.from, node.to)
          ) {
            const ordinary =
              node.node.parent?.name === 'Document' &&
              state.doc.lineAt(node.to).number - state.doc.lineAt(node.from).number < EDITABLE_TABLE_LINES;
            if (
              (inside(node.from, node.to, true) && (!ordinary || (head > node.from && head < node.to))) ||
              partialTable(node.from, node.to)
            )
              return false;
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
              undefined,
              undefined,
              ordinary,
              node.name === 'HTMLBlock',
            );
            return false;
          }
        },
      });
    } else if (slice.includes('|')) {
      for (const tbl of scanPipeTablesInWindow(state.doc, winFrom, winTo)) {
        if (replaced.overlaps(tbl.from, tbl.to)) continue;
        if (inside(tbl.from, tbl.to, true) || partialTable(tbl.from, tbl.to)) continue;
        addBlockRich(tbl.from, tbl.to, 'markdown', state.doc.sliceString(tbl.from, tbl.to));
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
