/** 阅读点分页交换。只信任本端传入的编辑保护名单，整页校验和落库在同一事务内完成。 */
import { invalidStudyRequest } from '../../data/contracts';
import {
  exchangeReadingPoints,
  exportReadingPointEvents,
  listReadingPointIssues,
  type PointEvent,
} from '../../sync/content-sync';
import { readingPointCardIds } from '../../sync/store';
import type { WorkerHandlers } from '../context';

type PointItem = { id: string; events: PointEvent[] };
const limit = 64;
const maxBytes = 1280 * 1024;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const validCard = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9:._-]{1,128}$/.test(id);

function protectedCards(raw: unknown) {
  if (raw === undefined) return new Set<string>();
  if (!Array.isArray(raw) || !raw.every(id => typeof id === 'string')) invalidStudyRequest();
  return new Set<string>(raw);
}

export const READING_POINT_HANDLERS: WorkerHandlers<{
  syncPointIssues: { points: 'issues' };
  syncPointsExport: { points: 'export' };
  syncPointsReceive: { points: 'receive' };
}> = {
  syncPointIssues: (ctx, _payload, body) => {
    if (body.after === null) return listReadingPointIssues(ctx.repository);
    const cursor = body.after as { cardId?: unknown; pointId?: unknown };
    if (
      !validCard(cursor?.cardId) ||
      (cursor.pointId !== null && (typeof cursor.pointId !== 'string' || cursor.pointId.length > 128))
    )
      invalidStudyRequest();
    return listReadingPointIssues(ctx.repository, { cardId: cursor.cardId, pointId: cursor.pointId });
  },
  syncPointsExport: (ctx, _payload, body) => {
    const after = body.after ?? '';
    if (after !== '' && !validCard(after)) invalidStudyRequest();
    const protectedIds = protectedCards(body.protectedIds);
    const db = ctx.repository;
    return db.transaction(() => {
      const ids = readingPointCardIds(db, after, limit + 1);
      const items: PointItem[] = [];
      let size = 0;
      for (const id of ids.slice(0, limit)) {
        if (!validCard(id)) invalidStudyRequest();
        const entry = { id, events: exportReadingPointEvents(db, id, protectedIds.has(id)) };
        const nextSize = size + bytes(entry) + Number(items.length > 0);
        if (nextSize + bytes({ items: [], next: id }) > maxBytes) {
          if (!items.length) invalidStudyRequest();
          break;
        }
        items.push(entry);
        size = nextSize;
      }
      return { items, next: items.length < ids.length ? items.at(-1)!.id : null };
    });
  },
  syncPointsReceive: (ctx, _payload, body) => {
    const { items } = body;
    if (!Array.isArray(items) || items.length > limit || bytes({ items }) > maxBytes) invalidStudyRequest();
    const protectedIds = protectedCards(body.protectedIds);
    return ctx.repository.transaction(() => {
      const result = { applied: 0, deferred: 0, conflicts: 0, changedIds: [] as string[] };
      let last = '';
      for (const entry of items) {
        const id: unknown = entry?.id;
        if (!validCard(id) || id <= last || !Array.isArray(entry.events)) invalidStudyRequest();
        last = id;
        const status = exchangeReadingPoints(ctx.repository, id, entry.events, protectedIds.has(id));
        result.applied += status.applied.length;
        result.deferred += status.deferred.length;
        result.conflicts += status.conflicts.length;
        if (status.applied.length) result.changedIds.push(id);
      }
      return result;
    });
  },
};
