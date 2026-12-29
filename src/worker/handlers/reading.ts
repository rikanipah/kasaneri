/** Worker 渐进阅读推送、进度登记与统计动作处理器。 */
import { buildWhere } from '../../catalog/where';
import { isReviewDeckId } from '../../core/model';
import { invalidStudyRequest, validateStudyChange, validateStudySubmission, validStudyId } from '../../data/contracts';
import type { StudyActions } from '../../study/contracts';
import type { StudyService } from '../../study/study';
import type { WorkerHandlers } from '../context';

export const READING_HANDLERS: WorkerHandlers<{
  enrollReadingCard: { study: 'enrollReading' };
  undoReadingEnrollment: { study: 'undoReadingEnrollment' };
  setTodoBuried: { study: 'setTodoBuried'; directory: 'invalidate' };
  setPushEnabled: { study: 'setPushEnabled' };
  setReadingPosition: { study: 'setReadingPosition' };
  readingStatistics: { study: 'config' | 'readingStatistics'; catalogData: 'blockedJson' };
  readingUnqueue: { study: 'unqueue' };
}> = {
  enrollReadingCard: (ctx, payload) => {
    const input = payload as StudyActions['enrollReadingCard']['input'];
    validateStudySubmission(input);
    if (
      !validStudyId(input.id) ||
      (input.memoryMode !== 'preserve' && input.memoryMode !== 'new') ||
      (input.useDefaultDeck !== undefined && input.useDefaultDeck !== true)
    )
      invalidStudyRequest();
    return ctx.study.enrollReading(input);
  },
  undoReadingEnrollment: (ctx, _payload, body) => {
    const { sessionId, previousDeckId } = body;
    if (
      (sessionId !== undefined && !validStudyId(sessionId)) ||
      (previousDeckId !== undefined && (!validStudyId(previousDeckId) || !isReviewDeckId(previousDeckId)))
    )
      invalidStudyRequest();
    const change = validateStudyChange(body.change);
    if (
      change.before.review?.enabled !== 0 ||
      change.before.reading.enabled !== 1 ||
      change.after.review?.enabled !== 1 ||
      change.after.reading.enabled !== 0
    )
      invalidStudyRequest();
    return ctx.study.undoReadingEnrollment(change, sessionId, previousDeckId);
  },
  setTodoBuried: (ctx, _payload, body) => {
    const { id, buried, undoEventId } = body;
    if (!validStudyId(id) || typeof buried !== 'boolean' || (undoEventId !== undefined && !validStudyId(undoEventId)))
      invalidStudyRequest();
    const result = ctx.study.setTodoBuried(id, buried, undoEventId);
    ctx.directory.invalidate();
    return result;
  },
  setPushEnabled: (ctx, _payload, body) => {
    const { id, enabled } = body;
    if (!validStudyId(id) || typeof enabled !== 'boolean') invalidStudyRequest();
    return ctx.study.setPushEnabled(id, enabled);
  },
  setReadingPosition: (ctx, _payload, body) => {
    if (!validStudyId(body.id)) invalidStudyRequest();
    return ctx.study.setReadingPosition(body.id, body.position as Parameters<StudyService['setReadingPosition']>[1]);
  },
  readingStatistics: (ctx, _payload, body) => {
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    const filter = query
      ? buildWhere(
          {
            blockedJson: ctx.repository.catalog.blockedJson,
            now: () => Date.now(),
            dayStartHour: actual =>
              actual ? ctx.study.config().settings.actualDayStartHour : ctx.study.config().settings.dayStartHour,
          },
          { query, kinds: [], statuses: [], conflictIds: [] },
        )
      : undefined;
    return ctx.study.readingStatistics({ ...body, query, filter } as Parameters<StudyService['readingStatistics']>[0]);
  },
  readingUnqueue: (ctx, _payload, body) => {
    if (!validStudyId(body.id) || !validStudyId(body.sessionId)) invalidStudyRequest();
    return ctx.study.unqueue(body.id, body.sessionId);
  },
};
