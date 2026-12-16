/** 视口级行内装饰：语法标记/链接/代码/列表/引用/公式行内渲染。 */
import { countColumn, type Range as DecorationRange } from '@codemirror/state';
import { Decoration, type DecorationSet } from '@codemirror/view';
import { attachmentCharacter, type AttachmentObject } from '../../../core/attachment-document';
import { inlineStyles } from '../text-styles';
import { CodeBlockCopy, RichWidget, TaskCheckbox, lastIndentGuideColumn } from '../widgets';
import { formulaMatches } from '../markdown-ext';
import { headingFoldControl } from '../headings';
import { hiddenCalloutBody } from '../quotes';
import { attachmentField } from '../attachments';
import { mergeVisibleWindows, IntervalSet, appendFastViewportMarkdown } from './fast-scan';
import { appendViewportAnchorHighlights, buildMathHighlight, collectPlacedAnchors } from './anchor-decorations';
import {
  type EditorDecorationInput,
  hiddenMarkdownMarker,
  makeEditHelpers,
  pushMathSourceTokens,
} from './decoration-input';
import { externalUrl } from '../widgets';

const codeLine = Decoration.line({ class: 'md-code-line' });
const firstCodeLine = Decoration.line({ class: 'md-code-line-start' });
const lastCodeLine = Decoration.line({ class: 'md-code-line-end' });
const hiddenCodeFence = Decoration.replace({});

/** 视口级行内装饰：合并可视窗口后逐窗口收集行内区间。 */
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
    const styles: { from: number; to: number; close: string; className: string }[] = [];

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
          if (node.name === 'HTMLTag' && !replaced.overlaps(node.from, node.to)) {
            const tag = state.sliceDoc(node.from, node.to);
            const style = inlineStyles.find(s => s.open === tag);
            if (style) styles.push({ ...style, from: node.from, to: node.to });
            else if (styles.at(-1)?.close === tag) {
              const open = styles.pop()!;
              if (open.to < node.from && state.doc.lineAt(open.from).number === state.doc.lineAt(node.to).number) {
                result.push(Decoration.mark({ class: open.className }).range(open.to, node.from));
                for (const marker of [open, node]) {
                  if (!inside(marker.from, marker.to) && !touches(marker.from, marker.to))
                    result.push(hiddenMarkdownMarker.range(marker.from, marker.to));
                }
              }
            }
          }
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
