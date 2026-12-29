/** 锚点编辑器坐标投影、有序区间二分查询及正文/公式高亮生成。 */
import { type EditorState, type Range as DecorationRange, type Text } from '@codemirror/state';
import { Decoration } from '@codemirror/view';
import { anchorSpans, documentStamp } from '../../../content/anchors';
import { documentOffset, projectDocument, type AttachmentObject } from '../../../core/attachment-document';
import { formatAssetEmbed } from '../../../core/image-occlusion';
import type { Anchor, HighlightVisibility } from '../../../core/model';
import { attachmentField } from '../attachments';

export type PlacedAnchor = { anchor: Anchor; type: string; from: number; to: number };
type PlacedAnchorArray = PlacedAnchor[] & { maxSpan?: number };

export interface AnchorPlacementInput {
  state: EditorState;
  section: 'question' | 'answer';
  anchors: Anchor[];
  highlights?: Partial<HighlightVisibility>;
  anchorMap: (anchor: Anchor) => Map<string, Array<{ start: number; end: number }>>;
  placedAnchors?: readonly PlacedAnchor[];
}

export function getPlacedMaxSpan(placed: readonly PlacedAnchor[]): number {
  const cached = (placed as PlacedAnchorArray).maxSpan;
  if (cached !== undefined) return cached;
  let maxSpan = 0;
  for (let i = 0; i < placed.length; i++) {
    const span = placed[i].to - placed[i].from;
    if (span > maxSpan) maxSpan = span;
  }
  (placed as PlacedAnchorArray).maxSpan = maxSpan;
  return maxSpan;
}

function buildFastOffsetConverter(objects: readonly AttachmentObject[]) {
  if (!objects.length) return (offset: number) => offset;
  if (objects.length <= 8) return (offset: number, after = false) => documentOffset(objects, offset, after);
  const starts = new Int32Array(objects.length);
  const lengths = new Int32Array(objects.length);
  const expansions = new Int32Array(objects.length);
  let exp = 0;
  for (let i = 0; i < objects.length; i++) {
    starts[i] = objects[i].at + exp;
    const len = formatAssetEmbed(objects[i].embed).length;
    lengths[i] = len;
    exp += len - 1;
    expansions[i] = exp;
  }
  return (offset: number, after = false): number => {
    let lo = 0,
      hi = starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] < offset) lo = mid + 1;
      else hi = mid;
    }
    const prev = lo - 1;
    if (prev >= 0) {
      const start = starts[prev];
      if (offset < start + lengths[prev]) return objects[prev].at + Number(after);
      return offset - expansions[prev];
    }
    return offset;
  };
}

export function collectPlacedAnchors(input: AnchorPlacementInput): PlacedAnchor[] {
  if (input.placedAnchors) return input.placedAnchors as PlacedAnchor[];
  const { state, section, anchors, highlights, anchorMap } = input;
  if (!anchors.length) return [];
  const objects = state.field(attachmentField);
  const docLen = state.doc.length;
  const toDocOffset = buildFastOffsetConverter(objects);
  let lazySource: string | null = null;
  let lazyStamp: string | undefined;
  const getSource = () => {
    if (lazySource === null) {
      lazySource = projectDocument({ text: state.doc.toString(), objects });
      lazyStamp = documentStamp(lazySource);
    }
    return lazySource;
  };
  const placed: PlacedAnchor[] = [];
  for (const anchor of anchors) {
    if ((anchor.section ?? 'question') !== section) continue;
    const type = anchor.highlight || 'extract';
    if (highlights?.[type] === false) continue;
    const live = anchor.nodeId ? anchorMap(anchor).get(anchor.nodeId) : undefined;
    const spans = live ?? anchorSpans(getSource(), anchor, lazyStamp);
    for (const span of spans) {
      try {
        const from = toDocOffset(span.start, false);
        const to = toDocOffset(span.end, true);
        if (to > from && to <= docLen) placed.push({ anchor, type, from, to });
      } catch {}
    }
  }
  placed.sort((a, b) => a.from - b.from || a.to - b.to);
  let maxSpan = 0;
  for (let i = 0; i < placed.length; i++) {
    const span = placed[i].to - placed[i].from;
    if (span > maxSpan) maxSpan = span;
  }
  (placed as PlacedAnchorArray).maxSpan = maxSpan;
  return placed;
}

// 公式与锚点相交即可着色，整表底色只用于覆盖完整表格的锚点。
export function buildWidgetHighlight(
  placed: readonly PlacedAnchor[],
  from: number,
  to: number,
  kind: 'math' | 'table' = 'math',
) {
  if (!placed.length) return undefined;
  let lo = 0,
    hi = placed.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (placed[mid].from < to) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return undefined;
  const searchFrom = from - getPlacedMaxSpan(placed);
  let startIdx = 0;
  if (searchFrom > 0) {
    let sLo = 0,
      sHi = lo;
    while (sLo < sHi) {
      const mid = (sLo + sHi) >> 1;
      if (placed[mid].from < searchFrom) sLo = mid + 1;
      else sHi = mid;
    }
    startIdx = sLo;
  }
  const highlighted: PlacedAnchor[] = [];
  for (let i = startIdx; i < lo; i++) {
    const entry = placed[i];
    if (kind === 'table' ? entry.from <= from && entry.to >= to : entry.to > from) highlighted.push(entry);
  }
  if (!highlighted.length) return undefined;
  return {
    types: highlighted.map(entry => entry.type),
    ids: highlighted
      .filter(entry => entry.type !== 'prerequisite')
      .flatMap(entry => entry.anchor.nodeId ?? [])
      .join(' '),
    prerequisiteIds: highlighted
      .filter(entry => entry.type === 'prerequisite')
      .flatMap(entry => entry.anchor.nodeId ?? [])
      .join(' '),
  };
}

export { buildWidgetHighlight as buildMathHighlight };

export function appendViewportAnchorHighlights(
  doc: Text,
  placed: readonly PlacedAnchor[],
  renderedMath: Array<[number, number]>,
  winFrom: number,
  winTo: number,
  result: DecorationRange<Decoration>[],
): void {
  if (!placed.length) return;
  renderedMath.sort((a, b) => a[0] - b[0]);
  const maxAnchorLen = getPlacedMaxSpan(placed);
  const searchFrom = winFrom - maxAnchorLen;
  let startIdx = 0;
  if (searchFrom > 0) {
    let lo = 0,
      hi = placed.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (placed[mid].from < searchFrom) lo = mid + 1;
      else hi = mid;
    }
    startIdx = lo;
  }
  for (let i = startIdx; i < placed.length; i++) {
    const { anchor, type, from, to } = placed[i];
    if (from >= winTo) break;
    if (to <= winFrom) continue;
    const cFrom = Math.max(from, winFrom),
      cTo = Math.min(to, winTo);
    const mark = Decoration.mark({
      class: 'irtree-extracted irtree-extracted-' + type,
      attributes: anchor.nodeId
        ? { [type === 'prerequisite' ? 'data-prerequisite-nodes' : 'data-anchor-node']: anchor.nodeId }
        : undefined,
    });
    let mathIndex = 0;
    for (let line = doc.lineAt(cFrom); line.from < cTo; line = doc.line(line.number + 1)) {
      const start = Math.max(cFrom, line.from);
      const lineSlice = doc.sliceString(start, Math.min(cTo, line.to));
      const nonblank = lineSlice.trim();
      if (nonblank) {
        let cursor = start + lineSlice.length - lineSlice.trimStart().length;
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
      if (line.to >= cTo) break;
    }
  }
}
