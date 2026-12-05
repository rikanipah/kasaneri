import { t } from '../core/i18n';
import type { ChildrenPage, ZoneKind } from '../core/model';
import type { StudyActions } from '../study/contracts';
import { validateSchedule } from '../sync/study-changes';

export function invalidStudyRequest(): never { throw Error(t('无效请求。')); }
export function validStudyId(value: unknown): value is string { return typeof value === 'string' && !!value.trim(); }
export function studyRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
export function validPrerequisiteMode(value: unknown): value is StudyActions['setPrerequisite']['input']['mode'] {
  return value === null || value === 'require' || value === 'ignore';
}
export function zoneKind(value: unknown): ZoneKind {
  if (value === 'review' || value === 'system') return value;
  throw Error(t('无效请求。'));
}
export function zoneId(value: unknown): string {
  if (typeof value === 'string' && value.trim()) return value;
  throw Error(t('无效请求。'));
}
export function zonePage(cursor: unknown, limit: unknown): { cursor: ChildrenPage['cursor']; limit?: number } {
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) throw Error(t('无效请求。'));
  if (cursor == null) return { cursor: null, limit };
  if (!studyRecord(cursor) || typeof cursor.position !== 'number' || !Number.isSafeInteger(cursor.position)) throw Error(t('无效请求。'));
  return { cursor: { position: cursor.position, id: zoneId(cursor.id) }, limit };
}
export function zonePlacement(peerId: unknown, after: unknown): [string | undefined, boolean] {
  if (after !== undefined && typeof after !== 'boolean') throw Error(t('无效请求。'));
  return [peerId == null ? undefined : zoneId(peerId), after ?? false];
}
export function validSessionMode(value: unknown): value is 'cards' | 'reading' {
  return value === 'cards' || value === 'reading';
}
export function validStudyRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
export function validateStudySubmission(value: unknown): asserts value is StudyActions['pauseCard']['input'] {
  const input = value as Partial<StudyActions['pauseCard']['input']> | null;
  if (!validStudyId(input?.sessionId) || !validStudyId(input?.token) || !validStudyRevision(input?.revision)) invalidStudyRequest();
}
export function validateStudyChange(value: unknown): StudyActions['undoBuryCard']['input']['change'] {
  const change = value as Partial<StudyActions['undoBuryCard']['input']['change']> | null;
  if (!validStudyId(change?.id)) invalidStudyRequest();
  return { id: change.id, before: validateSchedule(change.before), after: validateSchedule(change.after) };
}
