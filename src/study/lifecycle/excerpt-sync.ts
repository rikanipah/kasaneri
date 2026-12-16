/** 首次直接制卡和撤销与源卡排程同事务记录；同周期追加不重写首次期限。 */
import type { Repository } from '../../core/model';
import type { StudySettings } from '../../core/settings';
import { applyDirectExcerpt } from '../../reading/actions';
import { readSchedule, recordStudyChange, takeTodoSnapshot } from '../../sync/op-reducers';

function withPendingChange<T>(db: Repository, id: string | undefined, child: string, now: number, change: () => T): T {
  if (!id || !db.ascendingTodoPriority) return change();
  return db.transaction(() => {
    const before = readSchedule(db, id);
    const todoBefore = takeTodoSnapshot(db, id);
    const event = () =>
      (db.getSetting('creationUndoReading:' + child) as { excerptEvent?: string } | null)?.excerptEvent;
    const prior = event();
    const result = change();
    if (result && before) {
      const after = readSchedule(db, id)!;
      recordStudyChange(
        db,
        id,
        now,
        before,
        after,
        undefined,
        { category: 'todo', operation: 'excerpt-sync', excerptEvent: prior ?? event() },
        { todoBefore },
      );
    }
    return result;
  });
}

export function recordExcerpt(db: Repository, settings: StudySettings, sourceId: string, childId: string, now: number) {
  return withPendingChange(db, sourceId, childId, now, () =>
    applyDirectExcerpt(db, settings, { sourceId, childId, now }),
  );
}

export function undoExcerpt(db: Repository, childId: string, now: number) {
  const saved = db.getSetting('creationUndoReading:' + childId) as { sourceId?: string } | null;
  return withPendingChange(db, saved?.sourceId, childId, now, () => db.reading.undoDirectExcerptForChild(childId, now));
}
