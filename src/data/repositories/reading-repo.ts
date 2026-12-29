/** 渐进阅读仓储：承接阅读状态更新、阅读日志写入及阅读位置保存。 */
import { randomUUID } from 'node:crypto';
import { holdEvidence } from './hold-evidence';
import { t } from '../../core/i18n';
import type { SqlCore } from '../connection';

export type ReadingStateRow = {
  node_id: string;
  enabled: number;
  due_at: number;
  interval_ms: number;
  reps: number;
  last_read_at: number | null;
  buried_until: number;
  reading_position: number;
  revision: number;
};

export type ReadingQueueCandidateRow = {
  id: string;
  folder_id: string | null;
  parent_id?: string | null;
  priority?: number | null;
  position?: number | null;
  due_at: number;
  interval_ms: number | null;
  kind?: string;
  paused?: number;
  created?: string;
  pending?: number;
  action?: string | null;
  sort_days?: number;
  algorithm_due?: number;
};

export type ReadingAncestorRow = {
  id: string;
  parent_id: string | null;
  priority: number | null;
  position?: number;
};

const READING_DUE_SQL =
  "s.enabled=1 AND s.eligible=1 AND s.due_at<=? AND COALESCE(s.buried_until,0)<=? AND (n.kind!='cloze' OR COALESCE(r.enabled,0)=0)";

function folderScope(column: string, folderId: string | null): { filter: string; args: string[] } {
  if (!folderId) return { filter: '', args: [] };
  return {
    filter: ` AND ${column} IN(WITH RECURSIVE d(id) AS (SELECT ? UNION ALL SELECT n.id FROM nodes n JOIN d ON n.parent_id=d.id WHERE n.kind='folder' AND n.deleted_at IS NULL) SELECT id FROM d)`,
    args: [folderId],
  };
}

export class ReadingRepository {
  constructor(private readonly sql: SqlCore) {}

  applyReadingProgress(input: {
    nodeId: string;
    dueAt: number;
    interval: number;
    reps: number;
    now: number;
    enabled: number;
  }): ReadingStateRow | undefined {
    this.sql
      .query(
        'UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,last_read_at=?,enabled=?,revision=revision+1 WHERE node_id=?',
      )
      .run(input.dueAt, input.interval, input.reps, input.now, input.enabled, input.nodeId);
    return this.sql.query('SELECT * FROM reading_state WHERE node_id=?').get(input.nodeId) as
      | ReadingStateRow
      | undefined;
  }

  insertReadingLog(input: {
    eventId: string;
    nodeId: string;
    now: number;
    action: string;
    beforeJson: string;
    afterJson: string;
  }): void {
    this.sql
      .query(
        'INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state) VALUES(?,?,?,?,?,?)',
      )
      .run(input.eventId, input.nodeId, input.now, input.action, input.beforeJson, input.afterJson);
  }

  clearBuriedState(nodeId: string): void {
    this.sql.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(nodeId);
    this.sql.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(nodeId);
    this.sql.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(nodeId);
  }

  updateReadingPosition(nodeId: string, position: number): number {
    return Number(
      this.sql
        .query('UPDATE reading_state SET reading_position=?,revision=revision+1 WHERE node_id=?')
        .run(position, nodeId).changes,
    );
  }

  hasAbsolutePriorityNodes(): boolean {
    return Boolean(this.sql.query('SELECT 1 FROM nodes WHERE priority=0 AND deleted_at IS NULL LIMIT 1').get());
  }

  iterateQueueWithAbsPriority(folderId: string | null, now: number): Iterable<ReadingQueueCandidateRow> {
    const scope = folderScope('n.folder_id', folderId);
    return this.sql
      .query(`WITH RECURSIVE absolute_priority(id) AS (
        SELECT id FROM nodes WHERE priority=0 AND deleted_at IS NULL
        UNION ALL
        SELECT child.id FROM nodes child JOIN absolute_priority parent ON parent.id=child.parent_id
        WHERE child.priority IS NULL AND child.deleted_at IS NULL
      )
        SELECT n.id,n.parent_id,n.folder_id,n.priority,s.due_at,s.interval_ms FROM reading_state s JOIN nodes n ON n.id=s.node_id
        LEFT JOIN review_cards r ON r.node_id=n.id
        WHERE ${READING_DUE_SQL} ${scope.filter}
        ORDER BY n.id IN(SELECT id FROM absolute_priority) DESC,s.due_at,n.position,n.id`)
      .iterate(now, now, ...scope.args) as Iterable<ReadingQueueCandidateRow>;
  }

  iterateQueueSimple(folderId: string | null, now: number): Iterable<ReadingQueueCandidateRow> {
    const scope = folderScope('s.folder_id', folderId);
    return this.sql
      .query(`SELECT s.node_id AS id,s.folder_id,s.due_at,s.interval_ms
        FROM reading_state s
        WHERE s.enabled=1 AND s.eligible=1 AND s.due_at<=? AND COALESCE(s.buried_until,0)<=? ${scope.filter}
        ORDER BY s.due_at,s.node_id`)
      .iterate(now, now, ...scope.args) as Iterable<ReadingQueueCandidateRow>;
  }

  laterCount(id: string): number {
    const row = this.sql
      .query("SELECT COUNT(*) AS total FROM reading_log WHERE node_id=? AND action='later' AND undone_at IS NULL")
      .get(id);
    return Number(row?.total ?? 0);
  }

  holdEvidence(id: string, held: boolean) {
    return holdEvidence(this.sql, id, held);
  }

  lastTodoEvent(id: string, at: number) {
    return this.sql
      .query(
        'SELECT event_id,after_state FROM reading_log WHERE node_id=? AND reviewed_at=? AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1',
      )
      .get(id, at) as { event_id: string; after_state: string } | undefined;
  }

  retimeTodo(id: string, due: number, interval: number): void {
    this.sql
      .query('UPDATE reading_state SET due_at=?,interval_ms=?,revision=revision+1 WHERE node_id=?')
      .run(due, interval, id);
  }

  readingLoads(id: string, start: number, end: number): Iterable<{ due: number; count: number }> {
    // 按相对 start 的 UTC 学习日聚合，每 86400000ms 一个桶，避免调用方按任意到期时间戳逐个跨桥。
    return this.sql
      .query(`SELECT ? + bucket * 86400000 AS due, count(*) AS count FROM (
          SELECT CAST((due_at - ?) / 86400000 AS INTEGER) AS bucket FROM reading_state
          WHERE enabled=1 AND eligible=1 AND due_at>=? AND due_at<? AND node_id<>?
        ) GROUP BY bucket ORDER BY due`)
      .iterate(start, start, start, end, id) as Iterable<{ due: number; count: number }>;
  }

  iterateQueueByPriority(folderId: string | null, now: number): Iterable<ReadingQueueCandidateRow> {
    const scope = folderScope('s.folder_id', folderId);
    return this.sql
      .query(`SELECT n.id,s.folder_id,n.priority,s.due_at,s.interval_ms,n.kind,n.created_at AS created,
          CASE WHEN r.stage>0 OR json_extract(o.value,'$.paused')=1 THEN 1 ELSE 0 END AS paused,
          json_extract(o.value,'$.sort') AS sort_days,
          CASE WHEN s.reps=0 AND g.key IS NOT NULL THEN 1 ELSE 0 END AS pending,
          l.action, COALESCE(CASE WHEN json_extract(a.value,'$.event')=l.event_id THEN json_extract(a.value,'$.cycle.due') END,
          CASE WHEN json_valid(l.after_state) THEN json_extract(l.after_state,'$.todo.result.due') END,s.due_at) AS algorithm_due
        FROM reading_state s JOIN nodes n ON n.id=s.node_id
        LEFT JOIN review_cards r ON r.node_id=n.id
        LEFT JOIN settings o ON o.key='todoOrigin:'||n.id
        LEFT JOIN settings g ON g.key='readingPendingGrade:'||n.id
        LEFT JOIN settings a ON a.key='todoAdjustment:'||n.id
        LEFT JOIN reading_log l ON l.rowid=CASE WHEN s.reps>0 THEN
          (SELECT h.rowid FROM reading_log h WHERE h.node_id=n.id AND h.reviewed_at=s.last_read_at AND h.undone_at IS NULL ORDER BY h.rowid DESC LIMIT 1) END
        WHERE ${READING_DUE_SQL} AND n.deleted_at IS NULL AND n.kind<>'folder' ${scope.filter}`)
      .iterate(now, now, ...scope.args) as Iterable<ReadingQueueCandidateRow>;
  }

  queryNodeParentPriorityPositions(ids: string[]): ReadingAncestorRow[] {
    return this.sql
      .query('SELECT id,parent_id,priority,position FROM nodes WHERE id IN(SELECT value FROM json_each(?))')
      .all(JSON.stringify(ids)) as ReadingAncestorRow[];
  }

  queryNodeAncestors(ids: string[]): ReadingAncestorRow[] {
    return this.sql
      .query(`WITH RECURSIVE anc(id,parent_id,priority) AS (
      SELECT id,parent_id,priority FROM nodes WHERE id IN(SELECT value FROM json_each(?)) AND deleted_at IS NULL
      UNION
      SELECT p.id,p.parent_id,p.priority FROM nodes p JOIN anc c ON p.id=c.parent_id WHERE p.deleted_at IS NULL
    ) SELECT id,parent_id,priority FROM anc`)
      .all(JSON.stringify(ids)) as ReadingAncestorRow[];
  }

  getNodeParentPriority(id: string): ReadingAncestorRow | undefined {
    return this.sql.query('SELECT id,parent_id,priority FROM nodes WHERE id=? AND deleted_at IS NULL').get(id) as
      | ReadingAncestorRow
      | undefined;
  }

  recordPriorityChange(
    id: string,
    before: number | null,
    after: number | null,
    now: number,
    eventId: string,
    undo: boolean,
    restore?: string,
  ): void {
    if (!undo) {
      this.sql
        .query(`INSERT INTO study_operations
        (event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
        VALUES(?,'card-history-v1',?,'schedule',?,?,?)`)
        .run(eventId, id, now, restore ?? '{}', JSON.stringify({ operation: 'priority', before, after }));
      return;
    }
    // 手动调回旧值仍是新操作。只允许逆序撤销同卡尚未撤销的优先度事件，含同毫秒连续修改。
    const latest = this.sql
      .query(`SELECT event_id,before_state,after_state FROM study_operations
      WHERE node_id=? AND session_id='card-history-v1' AND kind='schedule' AND undone_at IS NULL
        AND CASE WHEN json_valid(after_state) THEN json_extract(after_state,'$.operation') END='priority'
      ORDER BY rowid DESC LIMIT 1`)
      .get(id) as { event_id: string; before_state: string; after_state: string } | undefined;
    const event = latest && JSON.parse(latest.after_state);
    if (latest?.event_id !== eventId || event.before !== after || event.after !== before)
      throw Error(t('卡片的排程已变化，无法撤销。'));
    const saved = JSON.parse(latest.before_state);
    if (saved.plan) {
      const { plan, due, interval, last, reps, previous } = saved;
      const key = 'todoAdjustment:' + id;
      const state = this.sql
        .query(
          'SELECT due_at,interval_ms,last_read_at,reps FROM reading_state WHERE node_id=? AND enabled=1 AND eligible=1',
        )
        .get(id) as { due_at: number; interval_ms: number; last_read_at: number; reps: number } | undefined;
      const adjustment = this.sql.getSetting(key) as { event: string; cycle: unknown } | null;
      if (
        !state ||
        ![due, interval, last, reps].every(Number.isSafeInteger) ||
        interval < 0 ||
        state.due_at !== plan.dueAt ||
        state.interval_ms !== plan.intervalMs ||
        state.last_read_at !== last ||
        state.reps !== reps ||
        this.lastTodoEvent(id, last)?.event_id !== plan.event ||
        adjustment?.event !== plan.event ||
        JSON.stringify(adjustment?.cycle) !== JSON.stringify(plan.cycle)
      )
        throw Error(t('卡片的排程已变化，无法撤销。'));
      this.retimeTodo(id, due, interval);
      if (previous === null) this.sql.query('DELETE FROM settings WHERE key=?').run(key);
      else this.sql.setSetting(key, previous);
    }
    this.sql.query('UPDATE study_operations SET undone_at=? WHERE event_id=?').run(now, eventId);
  }

  isPendingExcerptGrade(nodeId: string): boolean {
    return Boolean(this.sql.getSetting('readingPendingGrade:' + nodeId));
  }

  clearPendingExcerptGrade(nodeId: string): void {
    this.sql.query('DELETE FROM settings WHERE key=?').run('readingPendingGrade:' + nodeId);
  }

  applyDirectExcerptPendingGrade(input: {
    sourceId: string;
    childId: string;
    dueAt: number;
    intervalMs: number;
    now: number;
  }): boolean {
    const { sourceId, childId, dueAt, intervalMs, now } = input;
    const node = this.sql.query('SELECT kind FROM nodes WHERE id=? AND deleted_at IS NULL').get(sourceId) as
      | { kind?: string }
      | undefined;
    if (!node || node.kind === 'folder') return false;
    if (node.kind === 'cloze') {
      const review = this.sql.query('SELECT enabled FROM review_cards WHERE node_id=?').get(sourceId) as
        | { enabled?: number }
        | undefined;
      if (review?.enabled) return false;
    }
    if (this.sql.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold' LIMIT 1").get(sourceId)) return false;
    const row = this.sql
      .query(
        'SELECT due_at,interval_ms,reps,last_read_at,enabled,COALESCE(buried_until,0) AS buried_until,COALESCE(reading_position,0) AS reading_position FROM reading_state WHERE node_id=?',
      )
      .get(sourceId) as
      | {
          due_at: number;
          interval_ms: number;
          reps: number;
          last_read_at: number | null;
          enabled: number;
          buried_until: number;
          reading_position: number;
        }
      | undefined;
    if (!row) return false;
    if (Number(row.enabled) !== 1) {
      const last = this.sql
        .query(
          'SELECT action FROM reading_log WHERE node_id=? AND undone_at IS NULL ORDER BY reviewed_at DESC, rowid DESC LIMIT 1',
        )
        .get(sourceId) as { action?: string } | undefined;
      if (last?.action !== 'dismiss') return false;
    }
    const pending = this.sql.getSetting('readingPendingGrade:' + sourceId) as { childId?: string } | undefined;
    if (pending) {
      // 追加不改首次排程。只有撤销追加才释放首张的撤销保护，主动删除仍保留制卡事实。
      const first = pending.childId;
      if (first && first !== childId && !this.sql.getSetting('creationUndoReading:' + childId)) {
        const key = 'creationUndoReading:' + first;
        const saved = this.sql.getSetting(key) as { sourceId?: string; additional?: number } | undefined;
        if (saved?.sourceId === sourceId) {
          this.sql.setSetting(key, { ...saved, additional: (saved.additional ?? 0) + 1 });
          this.sql.setSetting('creationUndoReading:' + childId, { sourceId, first });
        }
      }
      return false;
    }
    const before = {
      due_at: Number(row.due_at),
      interval_ms: Number(row.interval_ms),
      reps: Number(row.reps),
      last_read_at: row.last_read_at == null ? null : Number(row.last_read_at),
      enabled: Number(row.enabled),
      buried_until: Number(row.buried_until || 0),
      reading_position: Number(row.reading_position || 0),
    };
    this.sql
      .query('UPDATE reading_state SET due_at=?,interval_ms=?,reps=0,enabled=1,revision=revision+1 WHERE node_id=?')
      .run(dueAt, intervalMs, sourceId);
    this.sql.setSetting('readingPendingGrade:' + sourceId, { childId, triggeredAt: now, dueAt, intervalMs });
    const excerptEvent = randomUUID();
    this.sql
      .query(`INSERT INTO study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state)
      VALUES(?,'card-history-v1',?,'schedule',?,'{}',?)`)
      .run(excerptEvent, sourceId, now, JSON.stringify({ operation: 'excerpt' }));
    this.sql.setSetting('creationUndoReading:' + childId, { sourceId, before, excerptEvent });
    return true;
  }

  undoDirectExcerptForChild(childId: string, at: number): { sourceId: string } | null {
    const saved = this.sql.getSetting('creationUndoReading:' + childId) as
      | {
          cleared?: boolean;
          sourceId?: string;
          excerptEvent?: string;
          first?: string;
          additional?: number;
          before?: {
            due_at: number;
            interval_ms: number;
            reps: number;
            last_read_at: number | null;
            enabled: number;
            buried_until: number;
            reading_position: number;
          };
        }
      | undefined;
    // 调用方已在同一事务撤回新卡。旧排程不可恢复时必须回滚，避免只删掉新卡。
    if (saved?.cleared) throw Error(t('卡片已清除算法数据，旧请求已失效。'));
    if (!saved?.sourceId) return null;
    if (saved.first) {
      const key = 'creationUndoReading:' + saved.first;
      const anchor = this.sql.getSetting(key) as { sourceId?: string; additional?: number } | undefined;
      if (anchor?.sourceId === saved.sourceId && anchor.additional && anchor.additional > 0)
        this.sql.setSetting(key, { ...anchor, additional: anchor.additional - 1 });
      this.sql.query('DELETE FROM settings WHERE key=?').run('creationUndoReading:' + childId);
      return null;
    }
    if (!saved.before) return null;
    if (saved.additional) throw Error(t('卡片的排程已变化，无法撤销。'));
    const { sourceId, before } = saved;
    // 仅恢复这次摘录仍在生效的排程，后续评价、留存和搁置不得被旧快照覆盖。
    const pending = this.sql.getSetting('readingPendingGrade:' + sourceId) as
      | { childId: string; dueAt: number; intervalMs: number }
      | undefined;
    if (pending?.childId !== childId) throw Error(t('卡片的排程已变化，无法撤销。'));
    const restored = this.sql
      .query(
        `UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,enabled=?,revision=revision+1
         WHERE node_id=? AND enabled=1 AND due_at=? AND interval_ms=? AND reps=0
           AND last_read_at IS ? AND COALESCE(buried_until,0)=?
           AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=reading_state.node_id AND tag='hold')
           AND NOT EXISTS(SELECT 1 FROM review_cards WHERE node_id=reading_state.node_id AND enabled=1)`,
      )
      .run(
        before.due_at,
        before.interval_ms,
        before.reps,
        before.enabled,
        sourceId,
        pending.dueAt,
        pending.intervalMs,
        before.last_read_at,
        before.buried_until,
      );
    if (!restored.changes) throw Error(t('卡片的排程已变化，无法撤销。'));
    if (saved.excerptEvent) {
      const changed = this.sql
        .query(`UPDATE study_operations SET undone_at=? WHERE event_id=? AND node_id=?
        AND session_id='card-history-v1' AND undone_at IS NULL`)
        .run(at, saved.excerptEvent, sourceId);
      if (!changed.changes) throw Error(t('卡片的排程已变化，无法撤销。'));
    }
    this.clearPendingExcerptGrade(sourceId);
    this.sql.query('DELETE FROM settings WHERE key=?').run('creationUndoReading:' + childId);
    return { sourceId };
  }
}
