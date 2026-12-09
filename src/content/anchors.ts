import type { Anchor } from '../core/model';

/**
 * 锚点：从正文里的一段文字，到「能不能在被编辑后找回它」的全部逻辑。
 * 锚点定位与编辑重算层，独立于卡片正文渲染管道。
 *
 * 一条锚点由一组字符区间表示，高亮锁定最初锚定的文字——
 * 在中间插入内容会把它断成两段，删掉文字只会缩短或丢掉对应那段，不再整段扩缩。
 */

export type AnchorRange = { start: number; end: number };

export function highlightOfKind(kind: string, fallback?: string): 'topic' | 'extract' | 'cloze' | 'related' {
  if (fallback === 'related') return 'related';
  if (kind === 'topic') return 'topic';
  if (kind === 'cloze') return 'cloze';
  if (kind === 'material') return 'extract';
  return fallback === 'topic' || fallback === 'extract' || fallback === 'cloze' ? fallback : 'extract';
}

export function documentStamp(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return text.length.toString(36) + ':' + hash.toString(36);
}

export function makeAnchor(text: string, from: number, to: number, section?: Anchor['section']): Anchor {
  return {
    quote: text.slice(from, to),
    prefix: text.slice(Math.max(0, from - 40), from),
    suffix: text.slice(to, to + 40),
    start: from,
    ranges: [{ start: from, end: to }],
    stamp: documentStamp(text),
    ...(section ? { section } : {}),
  };
}

export function anchorRanges(anchor: Anchor): AnchorRange[] {
  const stored = anchor.ranges?.length
    ? anchor.ranges
    : [{ start: anchor.start ?? 0, end: (anchor.start ?? 0) + (anchor.quote?.length ?? 0) }];
  const result: AnchorRange[] = [];
  for (const range of stored) {
    if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) continue;
    const start = Math.max(0, Math.floor(range.start));
    const end = Math.max(start, Math.floor(range.end));
    if (end > start) result.push({ start, end });
  }
  return result;
}

function splitLines(text: string): Array<{ start: number; text: string }> {
  const lines: Array<{ start: number; text: string }> = [];
  let start = 0;
  for (let index = 0; index <= text.length; index++) {
    if (index === text.length || text[index] === '\n') {
      lines.push({ start, text: text.slice(start, index) });
      start = index + 1;
    }
  }
  return lines;
}

const LINE_LCS_LIMIT = 400;

function lineStartAt(lines: Array<{ start: number; text: string }>, index: number, end: number): number {
  return index < lines.length ? lines[index].start : end;
}

function mapLine(
  map: Int32Array,
  oldText: string,
  newText: string,
  oldLine: { start: number; text: string },
  newLine: { start: number; text: string },
): void {
  const from = oldLine.start,
    to = newLine.start;
  for (let offset = 0; offset < oldLine.text.length; offset++) map[from + offset] = to + offset;
  const oldTail = from + oldLine.text.length,
    newTail = to + newLine.text.length;
  if (oldText[oldTail] === '\n' && newText[newTail] === '\n') map[oldTail] = newTail;
}

function buildCharMap(oldText: string, newText: string): Int32Array {
  const map = new Int32Array(oldText.length).fill(-1);
  if (oldText === newText) {
    for (let index = 0; index < oldText.length; index++) map[index] = index;
    return map;
  }
  const oldLines = splitLines(oldText),
    newLines = splitLines(newText);

  const shared = Math.min(oldLines.length, newLines.length);
  let prefixLines = 0;
  while (prefixLines < shared && oldLines[prefixLines].text === newLines[prefixLines].text) prefixLines++;
  let suffixLines = 0;
  while (
    suffixLines < shared - prefixLines &&
    oldLines[oldLines.length - 1 - suffixLines].text === newLines[newLines.length - 1 - suffixLines].text
  )
    suffixLines++;
  for (let index = 0; index < prefixLines; index++) mapLine(map, oldText, newText, oldLines[index], newLines[index]);
  for (let index = 0; index < suffixLines; index++)
    mapLine(
      map,
      oldText,
      newText,
      oldLines[oldLines.length - suffixLines + index],
      newLines[newLines.length - suffixLines + index],
    );
  mapLines(
    map,
    oldText,
    newText,
    oldLines.slice(prefixLines, oldLines.length - suffixLines),
    newLines.slice(prefixLines, newLines.length - suffixLines),
    lineStartAt(oldLines, oldLines.length - suffixLines, oldText.length),
    lineStartAt(newLines, newLines.length - suffixLines, newText.length),
  );
  return map;
}

function mapLines(
  map: Int32Array,
  oldText: string,
  newText: string,
  oldLines: Array<{ start: number; text: string }>,
  newLines: Array<{ start: number; text: string }>,
  oldEnd: number,
  newEnd: number,
): void {
  if (!oldLines.length || !newLines.length) return;
  if (oldLines.length <= LINE_LCS_LIMIT && newLines.length <= LINE_LCS_LIMIT) {
    mapLinesByLcs(map, oldText, newText, oldLines, newLines, oldEnd, newEnd);
    return;
  }
  const anchors = uniqueLineAnchors(oldLines, newLines);
  if (!anchors.length) {
    mapBlock(map, oldText, oldLines[0].start, oldEnd, newText, newLines[0].start, newEnd);
    return;
  }
  let oldAt = 0,
    newAt = 0;
  for (const [oldIndex, newIndex] of anchors) {
    mapLines(
      map,
      oldText,
      newText,
      oldLines.slice(oldAt, oldIndex),
      newLines.slice(newAt, newIndex),
      lineStartAt(oldLines, oldIndex, oldEnd),
      lineStartAt(newLines, newIndex, newEnd),
    );
    mapLine(map, oldText, newText, oldLines[oldIndex], newLines[newIndex]);
    oldAt = oldIndex + 1;
    newAt = newIndex + 1;
  }
  mapLines(map, oldText, newText, oldLines.slice(oldAt), newLines.slice(newAt), oldEnd, newEnd);
}

function mapLinesByLcs(
  map: Int32Array,
  oldText: string,
  newText: string,
  oldLines: Array<{ start: number; text: string }>,
  newLines: Array<{ start: number; text: string }>,
  oldEnd: number,
  newEnd: number,
): void {
  const rows = oldLines.length,
    columns = newLines.length;
  const table = new Uint16Array((rows + 1) * (columns + 1));
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      table[i * (columns + 1) + j] =
        oldLines[i].text === newLines[j].text
          ? table[(i + 1) * (columns + 1) + j + 1] + 1
          : Math.max(table[(i + 1) * (columns + 1) + j], table[i * (columns + 1) + j + 1]);
    }
  }
  let i = 0,
    j = 0;
  let blockOldStart = 0,
    blockNewStart = 0;
  const flushBlock = (oldLineIndex: number, newLineIndex: number) => {
    const oldFrom = lineStartAt(oldLines, blockOldStart, oldEnd);
    const oldTo = lineStartAt(oldLines, oldLineIndex, oldEnd);
    const newFrom = lineStartAt(newLines, blockNewStart, newEnd);
    const newTo = lineStartAt(newLines, newLineIndex, newEnd);
    if (oldFrom !== oldTo || newFrom !== newTo) mapBlock(map, oldText, oldFrom, oldTo, newText, newFrom, newTo);
  };
  while (i < rows && j < columns) {
    if (oldLines[i].text === newLines[j].text) {
      flushBlock(i, j);
      mapLine(map, oldText, newText, oldLines[i], newLines[j]);
      i++;
      j++;
      blockOldStart = i;
      blockNewStart = j;
      continue;
    }
    if (table[(i + 1) * (columns + 1) + j] >= table[i * (columns + 1) + j + 1]) i++;
    else j++;
  }
  flushBlock(rows, columns);
}

function uniqueLineAnchors(
  oldLines: Array<{ start: number; text: string }>,
  newLines: Array<{ start: number; text: string }>,
): Array<[number, number]> {
  const oldCount = new Map<string, number>(),
    newCount = new Map<string, number>();
  for (const line of oldLines) oldCount.set(line.text, (oldCount.get(line.text) ?? 0) + 1);
  for (const line of newLines) newCount.set(line.text, (newCount.get(line.text) ?? 0) + 1);
  const newAt = new Map<string, number>();
  for (let index = 0; index < newLines.length; index++) {
    const text = newLines[index].text;
    if (newCount.get(text) === 1) newAt.set(text, index);
  }
  const pairs: Array<[number, number]> = [];
  for (let index = 0; index < oldLines.length; index++) {
    const text = oldLines[index].text;
    if (oldCount.get(text) !== 1) continue;
    const at = newAt.get(text);
    if (at !== undefined) pairs.push([index, at]);
  }
  const pileTops: number[] = [];
  const previous = new Int32Array(pairs.length).fill(-1);
  for (let index = 0; index < pairs.length; index++) {
    const value = pairs[index][1];
    let low = 0,
      high = pileTops.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (pairs[pileTops[mid]][1] < value) low = mid + 1;
      else high = mid;
    }
    if (low > 0) previous[index] = pileTops[low - 1];
    if (low === pileTops.length) pileTops.push(index);
    else pileTops[low] = index;
  }
  const anchors: Array<[number, number]> = [];
  for (let at = pileTops.length ? pileTops[pileTops.length - 1] : -1; at >= 0; at = previous[at])
    anchors.push(pairs[at]);
  return anchors.reverse();
}

function mapBlock(
  map: Int32Array,
  oldText: string,
  oldFrom: number,
  oldTo: number,
  newText: string,
  newFrom: number,
  newTo: number,
): void {
  const oldBlock = oldText.slice(oldFrom, oldTo),
    newBlock = newText.slice(newFrom, newTo);
  if (!oldBlock.length || !newBlock.length) return;
  const limit = Math.min(oldBlock.length, newBlock.length);
  let prefix = 0;
  while (prefix < limit && oldBlock[prefix] === newBlock[prefix]) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix && oldBlock[oldBlock.length - 1 - suffix] === newBlock[newBlock.length - 1 - suffix])
    suffix++;
  const unchanged = prefix + suffix;
  const worthLcs =
    oldBlock.length + newBlock.length - 2 * unchanged > 0 &&
    oldBlock.length * newBlock.length <= 4_000_000 &&
    (unchanged === 0 || oldBlock.length > 2000 || newBlock.length > 2000);
  if (worthLcs) {
    const rows = oldBlock.length,
      columns = newBlock.length;
    const table = new Uint32Array((rows + 1) * (columns + 1));
    for (let i = rows - 1; i >= 0; i--)
      for (let j = columns - 1; j >= 0; j--)
        table[i * (columns + 1) + j] =
          oldBlock[i] === newBlock[j]
            ? table[(i + 1) * (columns + 1) + j + 1] + 1
            : Math.max(table[(i + 1) * (columns + 1) + j], table[i * (columns + 1) + j + 1]);
    let i = 0,
      j = 0;
    while (i < rows && j < columns) {
      if (oldBlock[i] === newBlock[j]) {
        map[oldFrom + i] = newFrom + j;
        i++;
        j++;
      } else if (table[(i + 1) * (columns + 1) + j] >= table[i * (columns + 1) + j + 1]) i++;
      else j++;
    }
    return;
  }
  for (let offset = 0; offset < prefix; offset++) map[oldFrom + offset] = newFrom + offset;
  for (let offset = 0; offset < suffix; offset++) map[oldTo - suffix + offset] = newTo - suffix + offset;
}

export function remapAnchor(oldText: string, newText: string, anchor: Anchor): Anchor | null {
  const ranges = anchorRanges(anchor);
  if (!ranges.length) return null;
  if (oldText === newText) return { ...anchor, ranges };
  const map = buildCharMap(oldText, newText);
  const segments: AnchorRange[] = [];
  for (const range of ranges) {
    let current: AnchorRange | null = null;
    for (let at = range.start; at < range.end && at < map.length; at++) {
      const target = map[at];
      if (target < 0) {
        current = null;
        continue;
      }
      if (current && target === current.end) current.end = target + 1;
      else {
        current = { start: target, end: target + 1 };
        segments.push(current);
      }
    }
  }
  if (!segments.length) return null;
  segments.sort((left, right) => left.start - right.start);
  const merged: AnchorRange[] = [];
  for (const segment of segments) {
    const last = merged[merged.length - 1];
    if (last && segment.start <= last.end) last.end = Math.max(last.end, segment.end);
    else merged.push({ ...segment });
  }
  const first = merged[0],
    last = merged[merged.length - 1];
  const quote = merged.map(segment => newText.slice(segment.start, segment.end)).join('');

  if (merged.length === 1 && quote === anchor.quote) {
    const intact =
      newText.slice(0, first.start).endsWith(anchor.prefix) && newText.startsWith(anchor.suffix, first.end);
    if (!intact) {
      const at = locateAnchor(newText, anchor);
      if (at >= 0 && at !== first.start) {
        const end = Math.min(newText.length, at + anchor.quote.length);
        return {
          ...anchor,
          ranges: [{ start: at, end }],
          start: at,
          stamp: documentStamp(newText),
          prefix: newText.slice(Math.max(0, at - 40), at),
          suffix: newText.slice(end, end + 40),
        };
      }
    }
  }
  return {
    ...anchor,
    ranges: merged,
    quote,
    stamp: documentStamp(newText),
    prefix: newText.slice(Math.max(0, first.start - 40), first.start),
    suffix: newText.slice(last.end, last.end + 40),
    start: first.start,
  };
}

export function locateAnchor(text: string, anchor: Anchor): number {
  if (!anchor.quote) return -1;
  const hits: number[] = [];
  for (let at = text.indexOf(anchor.quote); at >= 0; at = text.indexOf(anchor.quote, at + 1)) hits.push(at);
  if (hits.length === 1) return hits[0];
  const contextual = hits.filter(
    at => text.slice(0, at).endsWith(anchor.prefix) && text.startsWith(anchor.suffix, at + anchor.quote.length),
  );
  if (contextual.length === 1) return contextual[0];
  return anchor.start !== undefined && contextual.includes(anchor.start) ? anchor.start : -1;
}

export function resolveRanges(text: string, anchor: Anchor, currentStamp?: string): AnchorRange[] {
  const ranges = anchorRanges(anchor);
  if (
    currentStamp !== undefined &&
    anchor.stamp === currentStamp &&
    ranges.length > 0 &&
    ranges.every(range => range.end <= text.length)
  ) {
    return ranges;
  }
  const intact =
    ranges.length > 0 &&
    ranges.every(range => range.end <= text.length) &&
    ranges.map(range => text.slice(range.start, range.end)).join('') === anchor.quote;
  if (intact) return ranges;
  const at = locateAnchor(text, anchor);
  if (at < 0) {
    if (anchor.stamp) return [];
    return ranges.filter(range => range.end <= text.length);
  }
  return [{ start: at, end: Math.min(text.length, at + anchor.quote.length) }];
}

export function anchorSpans(text: string, anchor: Anchor, currentStamp?: string): AnchorRange[] {
  const ranges = resolveRanges(text, anchor, currentStamp);
  if (!ranges.length) return [];
  const visible = ranges.filter(
    range => range.start < text.length && range.end <= text.length && range.end > range.start,
  );
  if (visible.length) return visible;

  const at = locateAnchor(text, anchor);
  return at < 0 ? [] : [{ start: at, end: Math.min(text.length, at + anchor.quote.length) }];
}

export type DocumentChange = { fromA: number; toA: number; fromB: number; toB: number };

export function transformRanges(ranges: readonly AnchorRange[], changes: readonly DocumentChange[]): AnchorRange[] {
  if (!changes.length) return ranges.map(range => ({ ...range }));

  let segments = ranges.map(range => ({ ...range }));
  for (const change of changes) {
    const next: AnchorRange[] = [];
    for (const segment of segments) {
      if (change.toA <= segment.start || change.fromA >= segment.end) {
        next.push(segment);
        continue;
      }
      if (segment.start < change.fromA) next.push({ start: segment.start, end: change.fromA });
      if (change.toA < segment.end) next.push({ start: Math.max(change.toA, segment.start), end: segment.end });
    }
    segments = next;
  }
  if (!segments.length) return [];

  const mapPoint = (point: number, rightSticky: boolean): number => {
    let delta = 0;
    for (const change of changes) {
      if (point < change.fromA) return point + change.fromB - change.fromA;
      if (point > change.toA) {
        delta = change.toB - change.toA;
        continue;
      }
      return rightSticky ? change.toB : change.fromB;
    }
    return point + delta;
  };
  const mapped: AnchorRange[] = [];
  for (const segment of segments) {
    const start = mapPoint(segment.start, true),
      end = mapPoint(segment.end, false);
    if (end > start) mapped.push({ start, end });
  }
  mapped.sort((left, right) => left.start - right.start);
  const merged: AnchorRange[] = [];
  for (const range of mapped) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}
