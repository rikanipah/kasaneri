/** 留存来源须有可核验的队列切换。旧停推没有专用操作名，不能把停用直接当作停推。 */
import type { HoldEvidence, Repository } from '../../core/model';
import { isDeepStrictEqual } from 'node:util';

type Store = Pick<Repository, 'query' | 'getSetting'>;
type Schedule = {
  reading: { enabled: number; due_at: number; interval_ms: number; reps: number; last_read_at: number | null };
  review: {
    enabled: number;
    due_at: number;
    stage: number;
    state: string;
    algorithm_version: string;
    day_learning?: number;
  } | null;
  hold: boolean;
  buried?: boolean;
  leech: boolean;
  later?: boolean;
};
function valid(s: Schedule) {
  const r = s?.reading,
    c = s?.review;
  return (
    r &&
    [0, 1].includes(r.enabled) &&
    [r.due_at, r.interval_ms, r.reps].every(Number.isFinite) &&
    (r.last_read_at === null || Number.isFinite(r.last_read_at)) &&
    typeof s.hold === 'boolean' &&
    typeof s.leech === 'boolean' &&
    (s.buried === undefined || typeof s.buried === 'boolean') &&
    (c === null ||
      (c &&
        [0, 1].includes(c.enabled) &&
        [0, 1, 2, 3].includes(c.stage) &&
        Number.isFinite(c.due_at) &&
        typeof c.state === 'string' &&
        typeof c.algorithm_version === 'string'))
  );
}
function matchesStop(db: Store, id: string, s: Schedule) {
  const r = db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(id);
  const c = db
    .query('SELECT enabled,due_at,stage,state,algorithm_version,day_learning FROM review_cards WHERE node_id=?')
    .get(id);
  const tag = (name: string) => !!db.query('SELECT 1 FROM node_tags WHERE node_id=? AND tag=?').get(id, name);
  return (
    !!r &&
    isDeepStrictEqual({ ...r }, s.reading) &&
    (c ? !!s.review && isDeepStrictEqual({ ...c }, { day_learning: 0, ...s.review }) : s.review === null) &&
    tag('leech') === s.leech &&
    tag('buried') === !!s.buried
  );
}
export function holdEvidence(db: Store, id: string, held: boolean): HoldEvidence {
  const current = db
    .query(`SELECT n.kind,s.enabled AS push,s.last_read_at,r.enabled AS review FROM nodes n
   LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id WHERE n.id=?`)
    .get(id);
  if (!current || current.push !== 0 || current.review === 1) return { status: 'conflict' };
  const log = db
    .query(
      'SELECT action,reviewed_at FROM reading_log WHERE node_id=? AND undone_at IS NULL ORDER BY reviewed_at DESC,rowid DESC LIMIT 1',
    )
    .get(id);
  if (!held && log?.action === 'dismiss') return { status: 'completed' };
  const migrated = held ? db.getSetting('holdUpgradeItem:' + id) : null;
  const stopEvent =
    migrated &&
    typeof migrated === 'object' &&
    'status' in migrated &&
    migrated.status === 'stop' &&
    'event' in migrated
      ? migrated.event
      : undefined;
  const history = db
    .query(`SELECT event_id,before_state,after_state,reviewed_at FROM study_operations
  WHERE node_id=? AND kind='schedule' AND session_id='sync-schedule-v1' AND undone_at IS NULL ORDER BY rowid DESC`)
    .iterate(id);
  for (const row of history) {
    const event = String(row.event_id);
    const conflict = { status: 'conflict', event } as const;
    try {
      const before: Schedule = JSON.parse(String(row.before_state));
      const payload = JSON.parse(String(row.after_state));
      const after: Schedule = JSON.parse(payload.schedule);
      const detail = JSON.parse(payload.details);
      if (!valid(before) || !valid(after)) return { status: 'invalid', event };
      // 撤销取消留存只回到原留存，来源仍取此前有效的入留存事件。
      if (held && payload.compensation === true && !before.hold && after.hold && detail.action === 'queue') continue;
      const stop = !after.hold && !before.hold;
      if (held && before.hold === after.hold) {
        if (after.hold) continue;
        if (stopEvent !== event) return conflict;
      }
      if (
        before.hold ||
        (!held && !stop) ||
        detail.action !== 'queue' ||
        payload.compensation ||
        (detail.operation !== undefined &&
          detail.operation !== 'schedule' &&
          !(after.hold && detail.operation === 'hold-disabled')) ||
        detail.reset ||
        (detail.category !== undefined && detail.category !== 'operation') ||
        (before.reading.enabled && before.review?.enabled) ||
        after.reading.enabled ||
        after.review?.enabled
      )
        return conflict;
      const expected = {
        ...before,
        hold: after.hold,
        ...(after.later === true && !before.later && log?.action === 'later' && log.reviewed_at === row.reviewed_at
          ? { later: true }
          : {}),
        reading: { ...before.reading, enabled: 0 },
        review: before.review ? { ...before.review, enabled: 0 } : null,
      };
      if (!isDeepStrictEqual(after, expected)) return conflict;
      if (stop) {
        if (
          !before.reading.enabled ||
          before.review?.enabled ||
          log?.action === 'dismiss' ||
          (log &&
            (log.reviewed_at !== after.reading.last_read_at || Number(log.reviewed_at) > Number(row.reviewed_at))) ||
          (!log && (after.reading.last_read_at !== null || after.reading.reps !== 0)) ||
          !matchesStop(db, id, after)
        )
          return conflict;
        const newer = db
          .query(`SELECT 1 FROM study_operations WHERE node_id=? AND undone_at IS NULL
      AND reviewed_at>? LIMIT 1`)
          .get(id, Number(row.reviewed_at));
        if (newer) return conflict;
        return { status: 'stop', event };
      }
      if (before.review?.enabled) {
        if (current.kind === 'cloze' && current.review === null) return conflict;
        return { status: 'review', event };
      }
      if (before.reading.enabled) return { status: 'todo', event };
      if (log?.action === 'dismiss' && log.reviewed_at === before.reading.last_read_at)
        return { status: 'completed', event };
      if (detail.operation === 'hold-disabled') return { status: 'disabled', event };
      return { status: 'missing', event };
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
      return { status: 'invalid', event };
    }
  }
  // 仅在没有有效的本库队列切换时读取导入起点。后续重新留存始终优先采用最新操作。
  const baseline = held ? db.getSetting('importedHold:' + id) : null;
  if (!baseline) return { status: 'missing' };
  if (
    typeof baseline !== 'object' ||
    !('status' in baseline) ||
    !('event' in baseline) ||
    typeof baseline.event !== 'string' ||
    !baseline.event
  )
    return { status: 'conflict' };
  const { status, event } = baseline;
  if (!db.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold'").get(id)) return { status: 'conflict' };
  if (status === 'completed') {
    if (log?.action !== 'dismiss' || log.reviewed_at !== current.last_read_at) return { status: 'conflict' };
  } else if (status === 'review' || status === 'disabled') {
    if (current.review !== 0) return { status: 'conflict' };
  } else if (status !== 'todo' || (log?.action === 'dismiss' && log.reviewed_at === current.last_read_at)) {
    return { status: 'conflict' };
  }
  return { status, event };
}
