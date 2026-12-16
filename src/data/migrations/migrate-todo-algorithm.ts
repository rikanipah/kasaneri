/** 将旧待办的排程起点和优先度在同一事务中升级，保留原始日志及旧排程。 */
import type { Repository } from '../../core/model';
import { migrateHoldOrigins, pauseEvidence } from './migrate-hold-origins';
import { normalizeSettings } from '../../core/settings';
import { todoOrigin } from '../../core/todo-cycle';
import { offsetStudyDayStart } from '../../core/study-day';
import { hasAscendingPriorityLayout, migrateNodePriorityV48 } from './migrate-priority-v48';

// 由迁移总装在建立外部备份后调用，随后重新打开连接。不能在普通打开资料库时单独触发。
export function migrateTodoAlgorithmV48(repository: Repository, now: number) {
  return repository.transaction(() => {
    if (hasAscendingPriorityLayout(repository.db)) {
      if (repository.getSetting('todoAlgorithmV1')) return migrateNodePriorityV48(repository);
      throw Error('待办迁移需要原始优先度刻度。');
    }
    if (
      repository
        .query(`SELECT 1 FROM settings WHERE key GLOB 'todoBeforeUpgrade:*'
      OR key GLOB 'todoOrigin:*' OR key GLOB 'todoAdjustment:*' OR key='todoAlgorithmV1' LIMIT 1`)
        .get()
    )
      throw Error('待办迁移检测到已有记录，已停止以保护原数据。');
    const settings = normalizeSettings(repository.getSetting('studySettings') ?? {});
    const due = offsetStudyDayStart(now, settings.dayStartHour, settings.newCardWaitDays);
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(due)) throw Error('待办迁移日期无效。');
    const snapshot = todoOrigin(settings);
    migrateHoldOrigins(repository, now, snapshot);
    // 迁移凭据只在本地使用，既有同名数据是异常，不能覆盖。
    repository
      .query(`INSERT INTO settings(key,value)
    SELECT 'todoBeforeUpgrade:'||s.node_id,json_object('due',s.due_at,'interval',s.interval_ms,'reps',s.reps,
      'last',s.last_read_at,'priority',n.priority,'pending',g.value,
      'paused',CASE WHEN n.kind='cloze' AND (r.stage>0 OR EXISTS(
        SELECT 1 FROM study_operations h WHERE h.node_id=n.id AND ${pauseEvidence}
      )) THEN 1 ELSE 0 END)
    FROM reading_state s JOIN nodes n ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
    LEFT JOIN settings g ON g.key='readingPendingGrade:'||s.node_id
    WHERE s.enabled=1 AND NOT EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='hold') AND n.deleted_at IS NULL AND n.kind<>'folder' AND COALESCE(r.enabled,0)=0`)
      .run();
    migrateNodePriorityV48(repository);
    repository
      .query(`INSERT INTO settings(key,value) SELECT 'todoOrigin:'||s.node_id,
    json_set(?, '$.paused',json_extract(b.value,'$.paused'))
    FROM reading_state s JOIN settings b ON b.key='todoBeforeUpgrade:'||s.node_id`)
      .run(JSON.stringify(snapshot));
    repository
      .query(`UPDATE reading_state SET due_at=?,interval_ms=0,reps=0,last_read_at=NULL,revision=revision+1
    WHERE EXISTS(SELECT 1 FROM settings b WHERE b.key='todoBeforeUpgrade:'||reading_state.node_id)`)
      .run(due);
    repository
      .query(`DELETE FROM settings WHERE key IN(
    SELECT 'readingPendingGrade:'||s.node_id FROM reading_state s JOIN settings b ON b.key='todoBeforeUpgrade:'||s.node_id
    WHERE json_extract(b.value,'$.pending') IS NOT NULL)`)
      .run();
    repository.setSetting('todoAlgorithmV1', { at: now, due });
    return true;
  });
}
