/** 无 AST 快速文档门控、有序区间运算与轻量语法窗口扫描。 */
import { type EditorState, type Range as DecorationRange, type Text } from '@codemirror/state';
import { Decoration } from '@codemirror/view';
import { formulaMatches } from './editor-markdown';

export const LARGE_DOC_FAST_THRESHOLD = 300_000;

export function shouldUseFastSyntaxMode(text: string): boolean {
  const len = text.length;
  if (len > LARGE_DOC_FAST_THRESHOLD) return true;
  if (len < 24_000) return false;
  let lines = 1;
  let mathMarks = 0;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      if (++lines > 12_000) return true;
    } else if (code === 36) {
      if (++mathMarks > 3_000) return true;
    } else if (code === 92 && i + 1 < len && text.charCodeAt(i + 1) === 91) {
      if (++mathMarks > 3_000) return true;
    }
  }
  return false;
}

export function hasGiantPipeTable(text: string): boolean {
  if (text.length < 16_000 || !text.includes('|')) return false;
  let consecutive = 0;
  let lineStart = 0;
  const len = text.length;
  while (lineStart < len) {
    let lineEnd = text.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = len;
    const first = text.charCodeAt(lineStart);
    let isPipe = first === 124;
    if (!isPipe && lineEnd - lineStart > 4) {
      let pipes = 0;
      for (let i = lineStart; i < lineEnd; i++) {
        if (text.charCodeAt(i) === 124 && ++pipes >= 3) {
          isPipe = true;
          break;
        }
      }
    }
    if (isPipe) {
      if (++consecutive > 400) return true;
    } else {
      consecutive = 0;
    }
    lineStart = lineEnd + 1;
  }
  return false;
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

export class IntervalSet {
  private items: Array<[number, number]> = [];

  overlaps(from: number, to: number): boolean {
    const list = this.items;
    let lo = 0,
      hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid][1] <= from) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length && list[lo][0] < to && list[lo][1] > from;
  }

  hasExact(from: number, to: number): boolean {
    const list = this.items;
    let lo = 0,
      hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid][0] < from) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length && list[lo][0] === from && list[lo][1] === to;
  }

  add(from: number, to: number): void {
    if (to <= from) return;
    const list = this.items;
    if (!list.length || list[list.length - 1][0] <= from) {
      list.push([from, to]);
      return;
    }
    let lo = 0,
      hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid][0] < from) lo = mid + 1;
      else hi = mid;
    }
    list.splice(lo, 0, [from, to]);
  }
}

export function mergeIntervals(list: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const sorted = list
    .filter(([a, b]) => b > a)
    .map(([a, b]) => [a, b] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  if (!sorted.length) return [];
  const out: Array<[number, number]> = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = out[out.length - 1];
    if (sorted[i][0] <= prev[1]) prev[1] = Math.max(prev[1], sorted[i][1]);
    else out.push(sorted[i]);
  }
  return out;
}

export function unhydratedGaps(
  hydrated: ReadonlyArray<readonly [number, number]>,
  from: number,
  to: number,
): Array<[number, number]> {
  if (to <= from) return [];
  const gaps: Array<[number, number]> = [];
  let cursor = from;
  for (const [a, b] of hydrated) {
    if (b <= cursor) continue;
    if (a >= to) break;
    if (a > cursor) gaps.push([cursor, a]);
    cursor = Math.max(cursor, b);
    if (cursor >= to) return gaps;
  }
  if (cursor < to) gaps.push([cursor, to]);
  return gaps;
}

export function alignBlockWindowEnd(doc: Text, target: number): number {
  if (target >= doc.length) return doc.length;
  let lineNum = doc.lineAt(Math.max(0, target)).number;
  let steps = 0;
  while (lineNum < doc.lines && steps < 40) {
    if (!doc.line(lineNum + 1).text.trim()) break;
    lineNum++;
    steps++;
  }
  return doc.line(lineNum).to;
}

export function expandToBlockBoundary(doc: Text, from: number, to: number): [number, number] {
  let startLine = doc.lineAt(Math.max(0, from)).number;
  let endLine = doc.lineAt(Math.min(doc.length, to)).number;
  let steps = 0;
  while (startLine > 1 && steps < 40) {
    if (!doc.line(startLine - 1).text.trim()) break;
    startLine--;
    steps++;
  }
  steps = 0;
  while (endLine < doc.lines && steps < 40) {
    if (!doc.line(endLine + 1).text.trim()) break;
    endLine++;
    steps++;
  }
  return [doc.line(startLine).from, doc.line(endLine).to];
}

export function mergeVisibleWindows(
  doc: Text,
  ranges: readonly { from: number; to: number }[],
  margin = 2000,
): Array<[number, number]> {
  if (!ranges.length) return [];
  const expanded = ranges
    .map(({ from, to }) => {
      const f = doc.lineAt(Math.max(0, from - margin)).from;
      const t = doc.lineAt(Math.min(doc.length, to + margin)).to;
      return [f, t] as [number, number];
    })
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [expanded[0]];
  for (let i = 1; i < expanded.length; i++) {
    const prev = merged[merged.length - 1];
    if (expanded[i][0] <= prev[1]) prev[1] = Math.max(prev[1], expanded[i][1]);
    else merged.push(expanded[i]);
  }
  return merged;
}

export function isInsideFenceFast(doc: Text, pos: number): boolean {
  const line = doc.lineAt(Math.max(0, Math.min(doc.length, pos)));
  const startLine = Math.max(1, line.number - 200);
  let open = false;
  for (let n = startLine; n < line.number; n++) {
    const t = doc.line(n).text.trimStart();
    if (t.startsWith('```') || t.startsWith('~~~')) open = !open;
  }
  return open;
}

const tableSeparatorRe = /^\s*\|?(?:\s*:?-{1,}:?\s*\|)+\s*(?::?-{1,}:?\s*\|?)?\s*$/;

export function scanPipeTablesInWindow(doc: Text, winFrom: number, winTo: number): Array<{ from: number; to: number }> {
  const tables: Array<{ from: number; to: number }> = [];
  const startNum = doc.lineAt(Math.max(0, winFrom)).number;
  const endNum = doc.lineAt(Math.min(doc.length, winTo)).number;
  let n = startNum;
  while (n < endNum) {
    const headerLine = doc.line(n);
    if (!headerLine.text.includes('|')) {
      n++;
      continue;
    }
    const sepLine = doc.line(n + 1);
    if (!sepLine.text.includes('-') || !tableSeparatorRe.test(sepLine.text)) {
      n++;
      continue;
    }
    let lastNum = n + 1;
    while (lastNum < doc.lines) {
      const next = doc.line(lastNum + 1);
      if (!next.text.trim() || !next.text.includes('|')) break;
      lastNum++;
    }
    tables.push({ from: headerLine.from, to: doc.line(lastNum).to });
    n = lastNum + 1;
  }
  return tables;
}

export function appendFastViewportMarkdown(
  state: EditorState,
  winFrom: number,
  winTo: number,
  replaced: IntervalSet,
  inside: (from: number, to: number, includeStart?: boolean) => boolean,
  touches: (from: number, to: number) => boolean,
  quoteDepths: Map<number, number>,
  codeLine: Decoration,
  hiddenMarker: Decoration,
  result: DecorationRange<Decoration>[],
): void {
  const fStart = state.doc.lineAt(winFrom).number;
  const fEnd = state.doc.lineAt(winTo).number;
  let inFence = isInsideFenceFast(state.doc, winFrom);
  for (let num = fStart; num <= fEnd; num++) {
    const line = state.doc.line(num);
    const text = line.text;
    const trimmed = text.trimStart();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      result.push(codeLine.range(line.from));
      continue;
    }
    if (inFence) {
      result.push(codeLine.range(line.from));
      continue;
    }
    if (replaced.overlaps(line.from, line.to)) continue;
    const hMatch = /^(#{1,6})[ \t]+/.exec(text);
    if (hMatch) {
      result.push(Decoration.line({ class: 'md-heading-line md-heading-line-' + hMatch[1].length }).range(line.from));
      if (!inside(line.from, line.to, true) && !touches(line.from, line.to)) {
        result.push(hiddenMarker.range(line.from, line.from + hMatch[0].length));
      }
    }
    const qMatch = /^([ \t]*>)+/.exec(text);
    if (qMatch) {
      const depth = (qMatch[0].match(/>/g) ?? []).length;
      if (depth > 0) quoteDepths.set(num, depth);
    }
    if (text.includes('`')) {
      for (const m of text.matchAll(/`[^`\n]+`/g)) {
        const cFrom = line.from + m.index!,
          cTo = cFrom + m[0].length;
        if (!replaced.overlaps(cFrom, cTo)) result.push(Decoration.mark({ class: 'md-inline-code' }).range(cFrom, cTo));
      }
    }
    if (text.includes('==')) {
      for (const m of text.matchAll(/==[^=\n]+==/g)) {
        const mFrom = line.from + m.index!,
          mTo = mFrom + m[0].length;
        if (!replaced.overlaps(mFrom, mTo)) result.push(Decoration.mark({ class: 'md-highlight' }).range(mFrom, mTo));
      }
    }
  }
}
