/** 对安卓快照做运行时类型检查，所有 ID 都只用于查表，不用作文件名。 */
import { t } from '../../core/i18n';
import { parentFirstFolders } from './folder-order';

// 外部字段逐项解析，不把任意键传给桌面存储。
type Fields<K extends string> = Partial<Record<K, unknown>>;
type Snapshot = Fields<
  | 'savedAt'
  | 'snapshotHours'
  | 'versions'
  | 'ageMs'
  | 'offlineTrash'
  | 'offlineDefaultTrashAt'
  | 'trashAt'
  | 'trashDefaultBranch'
  | 'trashBatchRoot'
  | 'trashChildren'
  | 'cards'
  | 'folders'
  | 'systemFolders'
  | 'decks'
  | 'priorityScale'
  | 'deckSettings'
  | 'settings'
  | 'logs'
  | 'readingLogs'
  | 'relations'
  | 'prerequisites'
>;
type Node = Fields<
  | 'id'
  | 'parentId'
  | 'folderId'
  | 'sourceId'
  | 'kind'
  | 'title'
  | 'content'
  | 'answer'
  | 'anchor'
  | 'position'
  | 'priority'
  | 'revision'
  | 'createdAt'
  | 'contentUpdatedAt'
  | 'tags'
  | 'readingPoints'
  | 'readingPointsProtected'
  | 'readingPointLedger'
  | 'events'
  | 'shown'
  | 'document'
  | 'readingExcerpt'
  | 'history'
  | 'additional'
  | 'pending'
  | 'event'
  | 'triggeredAt'
  | 'intervalMs'
  | 'systemParentId'
  | 'systemFolderId'
  | 'systemPosition'
  | 'deckId'
>;
type Schedule = Fields<
  | 'enabled'
  | 'retentionSource'
  | 'readingEnabled'
  | 'readingPendingGrade'
  | 'readingDueAt'
  | 'readingReps'
  | 'readingLastAt'
  | 'readingOrigin'
  | 'readingIntervalMs'
  | 'readingBuriedUntil'
  | 'stage'
  | 'buriedUntil'
  | 'paused'
>;
type Review = Fields<
  | 'state'
  | 'reps'
  | 'lapses'
  | 'learningStep'
  | 'scheduledDays'
  | 'stability'
  | 'difficulty'
  | 'dueAt'
  | 'lastReviewAt'
  | 'dayLearning'
  | 'cardId'
>;
type Event = Fields<
  | 'eventId'
  | 'nodeId'
  | 'rating'
  | 'reviewedAt'
  | 'undoneAt'
  | 'algorithmVersion'
  | 'beforeState'
  | 'afterState'
  | 'details'
  | 'revlog'
  | 'action'
  | 'todo'
  | 'source'
  | 'version'
  | 'result'
  | 'at'
  | 'progress'
  | 'origin'
  | 'baseline'
  | 'days'
  | 'due'
  | 'count'
>;
type Relation = Fields<
  'childId' | 'relatedRole' | 'dependentId' | 'prerequisiteId' | 'dependentAnchor' | 'prerequisiteAnchor'
>;
type Point = Fields<'name' | 'section' | 'ranges' | 'start' | 'end'>;
export type Row = Snapshot & Node & Schedule & Review & Event & Relation & Point;

export function check(valid: unknown): asserts valid {
  if (!valid) throw Error(t('资料库完整性校验失败。'));
}
export function object(raw: unknown): Row {
  check(raw && typeof raw === 'object' && !Array.isArray(raw));
  return raw as Row;
}
export function rows(raw: unknown) {
  check(Array.isArray(raw));
  return raw.map(object);
}
export function text(raw: unknown) {
  check(typeof raw === 'string' && !raw.includes('\0'));
  return raw;
}
export function key(raw: unknown) {
  const id = text(raw);
  check(id.trim() && !/[\x00-\x1f"'<>\\]/.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id));
  return id;
}
export function number(raw: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  check(typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= min && raw <= max);
  return raw;
}
export function flag(raw: unknown) {
  check(typeof raw === 'boolean');
  return Number(raw);
}
export function indexed(raw: unknown, known = new Set<string>()) {
  const map = new Map<string, Row>();
  for (const item of rows(raw)) {
    const id = key(item.id);
    check(!known.has(id));
    known.add(id);
    map.set(id, item);
  }
  return map;
}
export function ordered(
  map: Map<string, Row>,
  parent: 'parentId' | 'systemParentId' | 'sourceId',
  roots?: Set<string>,
) {
  return parentFirstFolders(map, item => {
    if (item[parent] == null) return null;
    const id = key(item[parent]);
    check(map.has(id) || roots?.has(id));
    return id;
  });
}
