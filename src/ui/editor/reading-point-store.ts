/** 阅读点 Schema 47 本机承载编解码：settings 键 cardReadingPoints:<nodeId> 的结构校验与序列化。 */
import type { AnchorRange } from '../../content/anchors';
import type { ReadingPointMark } from './reading-points';

export const READING_POINTS_SETTING_PREFIX = 'cardReadingPoints:';
export const MAX_STORED_READING_POINTS = 200;
export const MAX_STORED_READING_POINT_RANGES = 32;
export const MAX_STORED_READING_POINT_NAME = 120;

export type ReadingPointSection = 'question' | 'answer';

export interface StoredReadingPoint extends ReadingPointMark {
  readonly section: ReadingPointSection;
}

export function readingPointsSettingKey(nodeId: string): `${typeof READING_POINTS_SETTING_PREFIX}${string}` {
  return `${READING_POINTS_SETTING_PREFIX}${nodeId}`;
}

export function normalizeReadingPointSection(value: unknown): ReadingPointSection {
  return value === 'answer' ? 'answer' : 'question';
}

/** 规范化本机阅读点承载值；非法项静默丢弃，缺省 section 回退为 question。 */
export function normalizeStoredReadingPoints(raw: unknown): StoredReadingPoint[] {
  let list: unknown = raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    list = (raw as { points?: unknown }).points;
  }
  if (!Array.isArray(list)) return [];
  const result: StoredReadingPoint[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (result.length >= MAX_STORED_READING_POINTS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as { id?: unknown; name?: unknown; ranges?: unknown; section?: unknown };
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    const name = typeof record.name === 'string' ? record.name.trim().slice(0, MAX_STORED_READING_POINT_NAME) : '';
    if (!id || id.length > 128 || seen.has(id) || !name || !Array.isArray(record.ranges)) continue;
    const ranges: AnchorRange[] = [];
    for (const range of record.ranges) {
      if (ranges.length >= MAX_STORED_READING_POINT_RANGES) break;
      if (!range || typeof range !== 'object') continue;
      const { start, end } = range as { start?: unknown; end?: unknown };
      if (
        typeof start !== 'number' ||
        typeof end !== 'number' ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end <= start
      )
        continue;
      ranges.push({ start, end });
    }
    if (!ranges.length) continue;
    seen.add(id);
    result.push({ id, name, ranges, section: normalizeReadingPointSection(record.section) });
  }
  return result;
}

/** 序列化为写入 settings 的纯 JSON 结构（仅保留 id/name/section/ranges）。 */
export function serializeReadingPoints(points: readonly StoredReadingPoint[]): StoredReadingPoint[] {
  const result: StoredReadingPoint[] = [];
  for (const point of points) {
    if (result.length >= MAX_STORED_READING_POINTS) break;
    const ranges = point.ranges
      .slice(0, MAX_STORED_READING_POINT_RANGES)
      .map(range => ({ start: range.start, end: range.end }));
    if (!ranges.length) continue;
    result.push({
      id: point.id,
      name: point.name.slice(0, MAX_STORED_READING_POINT_NAME),
      ranges,
      section: normalizeReadingPointSection(point.section),
    });
  }
  return result;
}

/** 按编辑区分组，供阅读点编辑器实例初始化。 */
export function readingPointsForSection(
  points: readonly StoredReadingPoint[],
  section: ReadingPointSection,
): ReadingPointMark[] {
  return points
    .filter(point => normalizeReadingPointSection(point.section) === section)
    .map(point => ({ id: point.id, name: point.name, ranges: point.ranges.map(range => ({ ...range })) }));
}
