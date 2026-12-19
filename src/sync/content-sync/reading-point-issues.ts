/** 从已落盘的阅读点历史生成只读清单。不调用交换、保存或裁决路径。 */
import type { Material } from '../../core/model';
import { readingPointCardIds } from '../store';
import { pointEvidence, type PointEvent } from './reading-point-exchange';

import type { PointIssue, PointPageCursor, PointPage, Branch } from '../../core/model';
type History = { events: unknown[]; shown: string[]; document: string | null };
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type IssueReader = {
  getNode(
    id: string,
    includeDeleted?: boolean,
  ): Readonly<Pick<Material, 'title' | 'content' | 'answer' | 'documents'>> | null;
  getSetting(key: ReturnType<typeof pointEvidence.historyKey | typeof pointEvidence.pointKey>): unknown;
};

function project(db: IssueReader, cardId: string): PointIssue[] {
  const node = db.getNode(cardId);
  const stored = node ?? db.getNode(cardId, true);
  const base = {
    cardId,
    title: stored?.title ?? '',
    cardState: node ? ('active' as const) : stored ? ('trash' as const) : ('missing' as const),
  };
  const invalid: PointIssue = { ...base, pointId: '', status: 'invalid', missing: [], local: 'unseen', branches: [] };
  let history: History | null, raw: unknown;
  try {
    history = db.getSetting(pointEvidence.historyKey(cardId)) as History | null;
    if (!history) return [];
    raw = db.getSetting(pointEvidence.pointKey(cardId));
  } catch (error) {
    if (error instanceof SyntaxError) return [invalid];
    throw error;
  }
  const list = raw == null ? [] : Array.isArray(raw) ? raw : (raw as { points?: unknown }).points;
  if (
    !Array.isArray(list) ||
    !Array.isArray(history.events) ||
    !Array.isArray(history.shown) ||
    history.events.length > 2048 ||
    history.shown.length > 2048 ||
    list.length > 200
  )
    return [invalid];
  const values = new Map<string, PointEvent>();
  const local = new Map<string, PointEvent['value']>();
  try {
    for (const row of history.events) {
      const event = pointEvidence.parse(cardId, row);
      values.set(event.event, event);
    }
    for (const row of list) {
      const point = pointEvidence.normalize(row, true);
      if (local.has(point.id)) return [invalid];
      local.set(point.id, point);
    }
  } catch {
    return [invalid];
  }
  const shown = new Map<string, PointEvent>();
  for (const version of history.shown) {
    const e = values.get(version);
    if (!e || shown.has(e.point)) return [invalid];
    shown.set(e.point, e);
  }
  const missing = new Map<string, Set<string>>();
  const consumed = new Set<string>();
  for (const event of values.values()) {
    if (!event.parent) continue;
    const parent = values.get(event.parent);
    if (!parent) {
      const ids = missing.get(event.point) ?? new Set<string>();
      ids.add(event.parent);
      missing.set(event.point, ids);
    } else if (parent.point !== event.point) return [invalid];
    else consumed.add(parent.event);
  }
  const groups = new Map<string, PointEvent[]>();
  for (const event of values.values()) {
    if (consumed.has(event.event)) continue;
    const heads = groups.get(event.point) ?? [];
    heads.push(event);
    groups.set(event.point, heads);
  }
  const current = node ? pointEvidence.documentId(node) : null;
  const rows: PointIssue[] = [];
  for (const pointId of [...groups.keys()].sort(order)) {
    const heads = groups.get(pointId)!;
    const selected = shown.get(pointId);
    const pending = missing.get(pointId);
    const active = local.get(pointId) ?? null;
    const adopted = selected && JSON.stringify(selected.value) === JSON.stringify(active);
    if (!pending && heads.length === 1 && adopted && heads[0].event === selected.event) continue;
    const branches: Branch[] = heads
      .sort((a, b) => order(a.event, b.event))
      .map(head => {
        let ancestor: PointEvent | undefined = head;
        while (ancestor && !ancestor.value) ancestor = ancestor.parent ? values.get(ancestor.parent) : undefined;
        const documentMatches = !!node && (head.binding?.document ?? head.document) === current;
        const ranges =
          documentMatches && node && head.value && pointEvidence.fits(head.value, node) ? head.value.ranges : null;
        return {
          event: head.event,
          adopted: !!adopted && selected?.event === head.event,
          deleted: !head.value,
          name: ancestor?.value?.name ?? null,
          section: ancestor?.value?.section ?? null,
          documentMatches,
          ranges,
        };
      });
    rows.push({
      ...base,
      pointId,
      branches,
      missing: [...(pending ?? [])].sort(),
      status: pending ? 'missing-history' : heads.length > 1 ? 'conflict' : 'deferred',
      local: adopted ? (active ? 'point' : 'deleted') : selected || active ? 'changed' : 'unseen',
    });
  }
  return rows;
}

/** 一次最多扫描 64 卡，卡内按点号断页。空结果仍可能需要翻页。 */
export function listReadingPointIssues(
  db: IssueReader & Parameters<typeof readingPointCardIds>[0],
  after: PointPageCursor | null = null,
  limit = 32,
): PointPage {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 64 ||
    (after &&
      (typeof after.cardId !== 'string' ||
        !/^[A-Za-z0-9:._-]{1,128}$/.test(after.cardId) ||
        (after.pointId !== null && (typeof after.pointId !== 'string' || after.pointId.length > 128))))
  )
    throw new RangeError('Invalid reading point cursor');
  const ids = readingPointCardIds(db, after?.cardId ?? '', 65);
  if (after && after.pointId !== null) ids.unshift(after.cardId);
  const items: PointIssue[] = [];
  let next: PointPageCursor | null = null;
  for (const cardId of ids.slice(0, 64)) {
    for (const row of project(db, cardId)) {
      if (cardId === after?.cardId && after.pointId !== null && row.pointId <= after.pointId) continue;
      if (items.length >= limit) return { items, next };
      items.push(row);
      next = { cardId, pointId: row.pointId };
    }
  }
  if (ids.length > 64) next = { cardId: ids[63], pointId: null };
  else next = null;
  return { items, next };
}
