/** 仅在排程分叉时寻找对应原件，限制到同卡仍有效的操作。 */
import type { SelectReader, WriteStatement, StudyChangeRow } from './ops-sql';

// 仅沿本卡有效的上一评分继承加入依赖，不能跨过暂停、清除或状态变化。
const priorEnrollmentReferenceSql = `SELECT details FROM review_log
    WHERE event_id=? AND node_id=? AND undone_at IS NULL AND after_state=?`;
export function priorEnrollmentReference(
  db: SelectReader<typeof priorEnrollmentReferenceSql, 'get'>,
  nodeId: string,
  eventId: string,
  before: string,
) {
  const row = db.query(priorEnrollmentReferenceSql).get(eventId, nodeId, before);
  if (typeof row?.details !== 'string' || !row.details.includes('decisionEnrollmentId')) return;
  try {
    const ref = JSON.parse(row.details).decisionEnrollmentId;
    if (typeof ref === 'string' && /^schedule:[a-f0-9-]{36}$/.test(ref)) return ref;
  } catch {
    return;
  }
}

const undoneGradeReferenceSql = `SELECT details FROM review_log
    WHERE event_id=? AND node_id=? AND undone_at=? AND before_state=? AND after_state=?`;
export function undoneGradeReference(
  db: SelectReader<typeof undoneGradeReferenceSql, 'get'>,
  nodeId: string,
  target: string,
  at: number,
  before: string,
  after: string,
) {
  const row = db.query(undoneGradeReferenceSql).get(target, nodeId, at, before, after);
  if (typeof row?.details === 'string') return JSON.parse(row.details)?.decisionEnrollmentId as unknown;
}

const recentCardOperationsSql = 'SELECT * FROM study_operations WHERE node_id=? ORDER BY rowid DESC LIMIT ?';
export function recentCardOperations(
  db: SelectReader<typeof recentCardOperationsSql, 'all'>,
  id: string,
  count: number,
) {
  return db.query(recentCardOperationsSql).all(id, count) as StudyChangeRow[];
}

const singlePendingRejoinSql = `SELECT key,value FROM settings
    WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value) AND json_extract(value,'$.detail.nodeId')=?
    AND json_extract(value,'$.archived')=0
    AND NOT EXISTS(SELECT 1 FROM review_log WHERE node_id=? AND reviewed_at>=?)
    AND NOT EXISTS(SELECT 1 FROM reading_log WHERE node_id=? AND reviewed_at>=?) LIMIT 3`;
/** 仅在独立的未决冲突里重查较新评价；已裁决、已归档或同卡多分支全部保留原处理。 */
export function singlePendingRejoin(db: SelectReader<typeof singlePendingRejoinSql, 'all'>, id: string, since: number) {
  return db.query(singlePendingRejoinSql).all(id, id, since, id, since) as { key: string; value: string }[];
}

const markRejoinReplaySql = `UPDATE study_operations SET after_state=json_set(after_state,'$.replayedRejoin',?)
    WHERE node_id=? AND event_id=? AND session_id='sync-schedule-v1'`;
export function markRejoinReplay(
  db: WriteStatement<typeof markRejoinReplaySql>,
  id: string,
  snapshot: string,
  resumed: string,
) {
  db.query(markRejoinReplaySql).run(resumed, id, snapshot);
}

// 120/210 最后写入的加入是首次加入，仅本机记录其后实际生效的再加入，原始同步内容不变。
const markEffectiveEnrollmentSql = `UPDATE study_operations SET after_state=json_set(after_state,'$.effectiveEnrollment',?)
    WHERE node_id=? AND event_id=? AND session_id='sync-schedule-v1'`;
export function markEffectiveEnrollment(
  db: WriteStatement<typeof markEffectiveEnrollmentSql>,
  id: string,
  first: string,
  last: string,
) {
  db.query(markEffectiveEnrollmentSql).run(last, id, first);
}

const activeExcerptRowsSql = `SELECT * FROM study_operations WHERE node_id=? AND session_id='sync-schedule-v1'
    AND reviewed_at=? AND undone_at IS NULL AND json_valid(after_state)
    AND json_valid(json_extract(after_state,'$.details'))
    AND json_extract(json_extract(after_state,'$.details'),'$.operation')='excerpt-sync'`;
export function activeExcerptRows(db: SelectReader<typeof activeExcerptRowsSql, 'all'>, id: string, at: number) {
  return db.query(activeExcerptRowsSql).all(id, at) as StudyChangeRow[];
}

// 已有学习记忆时，保留记忆再加入可以得到完全一样的排程。用原加入事件区分两次暂停。
const enrollmentSourceSql = `SELECT coalesce(json_extract(after_state,'$.effectiveEnrollment'),event_id) AS event_id FROM study_operations WHERE node_id=? AND session_id='sync-schedule-v1'
    AND undone_at IS NULL AND json_valid(after_state) AND json_valid(json_extract(after_state,'$.details'))
    AND json_extract(json_extract(after_state,'$.details'),'$.operation')='enroll-review'
    ORDER BY rowid DESC LIMIT 1`;
export function enrollmentSource(db: SelectReader<typeof enrollmentSourceSql, 'get'>, id: string) {
  const row = db.query(enrollmentSourceSql).get(id);
  const eventId = String(row?.event_id ?? '');
  return /^schedule:[a-f0-9-]{36}$/.test(eventId) ? eventId : undefined;
}

/** 必须有另一条完全相同的暂停，并有随后从该状态恢复到当前状态的加入记录。 */
const repeatedPauseSql = `SELECT 1 FROM study_operations p JOIN study_operations r
    ON r.node_id=p.node_id AND r.session_id=p.session_id AND r.rowid>p.rowid
    WHERE p.node_id=? AND p.session_id='sync-schedule-v1' AND p.event_id<>?
    AND p.undone_at IS NULL AND r.undone_at IS NULL AND p.before_state=?
    AND json_extract(p.after_state,'$.schedule')=? AND json_extract(p.after_state,'$.details')=?
    AND r.before_state=? AND json_extract(r.after_state,'$.schedule')=?
    AND json_extract(json_extract(r.after_state,'$.details'),'$.operation')='enroll-review'
    AND r.reviewed_at>=p.reviewed_at LIMIT 1`;
export function repeatedPause(
  db: SelectReader<typeof repeatedPauseSql, 'get'>,
  id: string,
  event: string,
  before: string,
  after: string,
  details: string,
  current: string,
) {
  return !!db.query(repeatedPauseSql).get(id, event, before, after, details, after, current);
}
