/** 处理待办的临时搁置、取消与事件级撤销。 */
import { t } from '../../core/i18n';
import { nextDayStartMs } from '../../core/study-day';
import { localScheduleEvent } from '../../sync/store';
import {
  parseSchedule,
  readSchedule,
  recordScheduleUndo,
  recordStudyChange,
  sameScheduleStrict,
  scheduleUndoStatus,
} from '../../sync/op-reducers';
import { deleteBuriedTagAndClear, expireBuriedStateForNode, setCardBuriedRows } from '../store';
import type { LifecycleEnv } from './env';

/** 右键待办搁置只修改搁置标记和截止时刻，撤销不能借另一张卡或另一笔操作延长截止日。 */
export function setTodoBuried(ctx: LifecycleEnv, id: string, buried: boolean, undoEventId?: string) {
  const db = ctx.store.repository;
  const eventId = db.transaction(() => {
    const now = ctx.now();
    const node = db.getNode(id);
    if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
    if (typeof buried !== 'boolean' || (undoEventId !== undefined && !undoEventId)) throw Error(t('无效请求。'));
    const conflict = () => Error(t('卡片的排程已变化，无法撤销。'));
    if (buried && !undoEventId) expireBuriedStateForNode(db, id, now);
    const before = readSchedule(db, id);
    const active = ctx.store.getRawReadingStateRow(id)?.buried_until ?? 0;
    if (
      !before?.reading.enabled ||
      before.hold ||
      before.review?.enabled ||
      !!before.buried === buried ||
      !!before.buried !== active > now
    )
      throw Error(t('卡片状态已变化，请重新确认。'));
    let until = buried ? nextDayStartMs(now, ctx.pool.getSettings().dayStartHour) : active;
    if (undoEventId) {
      const row = localScheduleEvent(db, id, undoEventId);
      if (!row) throw conflict();
      const prior = parseSchedule(row.before_state);
      const value = JSON.parse(row.after_state);
      const status = scheduleUndoStatus(db, id, undoEventId, prior, before, true);
      until = value.todoBurialUntil;
      if (
        typeof status === 'string' ||
        status.batch ||
        !!prior.buried !== buried ||
        !Number.isSafeInteger(until) ||
        until <= now ||
        (!buried && active !== until)
      )
        throw conflict();
      if (buried) setCardBuriedRows(db, id, until);
      else deleteBuriedTagAndClear(db, id);
      const restored = readSchedule(db, id)!;
      if (!sameScheduleStrict(restored, prior)) throw conflict();
      recordScheduleUndo(db, id, now, before, restored, undoEventId);
      return undoEventId;
    }
    if (buried) setCardBuriedRows(db, id, until);
    else deleteBuriedTagAndClear(db, id);
    const event = recordStudyChange(
      db,
      id,
      now,
      before,
      readSchedule(db, id)!,
      undefined,
      { category: 'operation', operation: 'schedule' },
      { todoBurialUntil: until },
    );
    if (!event) throw conflict();
    return event;
  });
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
  return { eventId };
}
