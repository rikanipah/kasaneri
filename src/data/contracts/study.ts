/** 复习与待办会话提交、排程变更及先修模式校验。 */
import { validateSchedule, type Schedule } from '../../sync/op-reducers';
import { invalid, validStudyId, validStudyRevision } from './primitives';

export function validPrerequisiteMode(value: unknown): value is null | 'require' | 'ignore' {
  return value === null || value === 'require' || value === 'ignore';
}

export function validSessionMode(value: unknown): value is 'cards' | 'reading' {
  return value === 'cards' || value === 'reading';
}

export function validateStudySubmission(
  value: unknown,
): asserts value is { sessionId: string; token: string; revision: number } {
  const input = value as Partial<{ sessionId: string; token: string; revision: number }> | null;
  if (!validStudyId(input?.sessionId) || !validStudyId(input?.token) || !validStudyRevision(input?.revision)) invalid();
}

export function validateStudyChange(value: unknown): {
  id: string;
  before: Schedule;
  after: Schedule;
  eventId?: string;
} {
  const change = value as Partial<{ id: string; before: unknown; after: unknown; eventId: unknown }> | null;
  if (!validStudyId(change?.id)) invalid();
  if (change?.eventId !== undefined && change.eventId !== null && !validStudyId(change.eventId)) invalid();
  const eventId = typeof change?.eventId === 'string' ? change.eventId : undefined;
  return { id: change.id, before: validateSchedule(change.before), after: validateSchedule(change.after), eventId };
}
