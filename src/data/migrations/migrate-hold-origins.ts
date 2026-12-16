/** D07 在同一事务内调用。报告和转换依据只在本库保存，不重写或伪造历史操作。 */
import type { HoldEvidence, Repository } from '../../core/model';
import type { TodoOrigin } from '../../core/todo-cycle';

// 旧版没有 pause-todo 操作名，必须同时有复习退出、待办开启和非留存状态。
export const pauseEvidence = `h.session_id='sync-schedule-v1' AND h.kind='schedule' AND h.undone_at IS NULL
  AND CASE WHEN json_valid(h.before_state) AND json_valid(h.after_state)
  THEN CASE WHEN json_valid(json_extract(h.after_state,'$.schedule')) AND json_valid(json_extract(h.after_state,'$.details'))
  THEN json_extract(json_extract(h.after_state,'$.details'),'$.action')='queue'
    AND json_extract(h.before_state,'$.review.enabled')=1 AND json_extract(h.before_state,'$.hold')=0
    AND json_extract(json_extract(h.after_state,'$.schedule'),'$.review.enabled')=0
    AND json_extract(json_extract(h.after_state,'$.schedule'),'$.reading.enabled')=1
    AND json_extract(json_extract(h.after_state,'$.schedule'),'$.hold')=0 END END`;

export function migrateHoldOrigins(db: Repository, at: number, defaults: TodoOrigin) {
  if (db.query("SELECT 1 FROM settings WHERE key='holdUpgradeV1' OR key GLOB 'holdUpgradeItem:*' LIMIT 1").get())
    throw Error('留存迁移发现已有记录，已停止以保护原数据。');
  const counts: Record<HoldEvidence['status'], number> = {
    stop: 0,
    review: 0,
    todo: 0,
    completed: 0,
    conflict: 0,
    missing: 0,
    invalid: 0,
    disabled: 0,
  };
  const paused = db.query(`SELECT 1 FROM study_operations h WHERE h.node_id=? AND ${pauseEvidence} LIMIT 1`);
  const tag = db.query("INSERT INTO node_tags(node_id,tag) VALUES(?,'hold')");
  // 按主键分页，先读完当前页再改变标签，避免正在扫描的游标被写入影响。
  const page = db.query(`SELECT n.id,n.kind,r.stage,h.node_id AS held FROM nodes n
  LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
  LEFT JOIN node_tags h ON h.node_id=n.id AND h.tag='hold'
  WHERE n.id>? AND n.deleted_at IS NULL AND n.kind<>'folder'
    AND (h.node_id IS NOT NULL OR (s.enabled=0 AND COALESCE(r.enabled,0)=0))
  ORDER BY n.id LIMIT 256`);
  let cursor = '';
  for (;;) {
    const rows = page.all(cursor);
    for (const row of rows) {
      const id = String(row.id);
      cursor = id;
      const held = row.held !== null;
      const evidence = db.reading.holdEvidence(id, held);
      counts[evidence.status]++;
      if (!held && evidence.status === 'completed') continue;
      const isPaused =
        (evidence.status === 'stop' || evidence.status === 'todo') &&
        row.kind === 'cloze' &&
        (Number(row.stage) > 0 || !!paused.get(id));
      if (evidence.status === 'stop') tag.run(id);
      if (isPaused) db.setSetting('todoOrigin:' + id, { ...defaults, paused: true });
      db.setSetting('holdUpgradeItem:' + id, { ...evidence, held, paused: isPaused });
    }
    if (rows.length < 256) break;
  }
  db.setSetting('holdUpgradeV1', { at, counts });
}
