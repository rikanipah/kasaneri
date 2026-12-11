/** 复习与待办会话提交、排程变更及先修模式校验。 */
import type { StudyActions } from '../../study/contracts';
import { validateSchedule } from '../../sync/op-reducers';
import { invalid, validStudyId, validStudyRevision } from './primitives';

export function validPrerequisiteMode(value: unknown): value is StudyActions['setPrerequisite']['input']['mode'] {
  return value === null || value === 'require' || value === 'ignore';
}

export function validSessionMode(value: unknown): value is 'cards' | 'reading' {
  return value === 'cards' || value === 'reading';
}

export function validateStudySubmission(value: unknown): asserts value is StudyActions['pauseCard']['input'] {
  const input = value as Partial<StudyActions['pauseCard']['input']> | null;
  if (!validStudyId(input?.sessionId) || !validStudyId(input?.token) || !validStudyRevision(input?.revision)) invalid();
}

export function validateStudyChange(value: unknown): StudyActions['undoBuryCard']['input']['change'] {
  const change = value as Partial<StudyActions['undoBuryCard']['input']['change']> | null;
  if (!validStudyId(change?.id)) invalid();
  return { id: change.id, before: validateSchedule(change.before), after: validateSchedule(change.after) };
}
