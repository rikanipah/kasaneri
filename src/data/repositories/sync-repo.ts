/** 同步仓储：承接同步事件游标流、冲突决策及排程状态读写。 */
import { createHash } from 'node:crypto';
import type { NodeKind } from '../../core/model';
import type { SqlCore } from '../connection';

export type SyncOpKind = 'review' | 'reading' | 'study' | 'memory' | 'retired';

const MAX_STREAM_LIMIT = 5000;
const SCHEDULE_SESSION = 'sync-schedule-v1';
const PRIORITY_SESSION = 'sync-priority-v1';
const SCHEDULE_PREFIX = 'schedule:';
const PRIORITY_PREFIX = 'schedule:priority:';
const MEMORY_PREFIX = 'memory:';

export type SyncOpStreamRow = {
  seq: number;
  event_id: string;
  kind: string;
};

export type SyncOpReviewLogRow = {
  event_id: string;
  node_id: string;
  reviewed_at: number;
  rating: number | null;
  algorithm_version: string | null;
  before_state: string | null;
  after_state: string | null;
  details: string | null;
  undone_at: number | null;
};

export type SyncOpReadingLogRow = {
  event_id: string;
  node_id: string;
  reviewed_at: number;
  action: string | null;
  before_state: string | null;
  after_state: string | null;
  undone_at: number | null;
};

export type SyncOpStudyOperationRow = {
  event_id: string;
  node_id: string;
  reviewed_at: number;
  before_state: string;
  after_state: string;
};

export type SyncOpMemoryEventRow = {
  event_id: string;
  scope: string;
  a_id: string;
  b_id: string;
  state: string;
  payload: string | null;
  updated_at: number;
};

export type SyncOpsStreamPlanRequest = {
  existingIndexId: string | null;
  sinceSeq: number;
  limit: number;
  indexId: string;
  studyChanges: boolean;
};

export interface SyncOpsStreamPlanInput extends SyncOpsStreamPlanRequest {
  streamRows: SyncOpStreamRow[];
  reviewRows: SyncOpReviewLogRow[];
  readingRows: SyncOpReadingLogRow[];
  scheduleRows: SyncOpStudyOperationRow[];
  priorityRows: SyncOpStudyOperationRow[];
  memoryRows: SyncOpMemoryEventRow[];
}

export class SyncRepository {
  constructor(private readonly sql: SqlCore) {}

  listSettingsByGlob(globPattern: string, orderDesc = false): string[] {
    return (
      this.sql
        .query(`SELECT value FROM settings WHERE key GLOB ? ORDER BY key ${orderDesc ? 'DESC' : 'ASC'}`)
        .all(globPattern) as Array<{ value: unknown }>
    ).map(row => String(row.value));
  }

  listLocalChildrenRefs(nodeId: string): Array<{ id: string; title: string; kind: NodeKind }> {
    return (
      this.sql
        .query('SELECT id,title,kind FROM nodes WHERE parent_id=? AND deleted_at IS NULL ORDER BY position,id')
        .all(nodeId) as Array<{ id: unknown; title: unknown; kind: NodeKind }>
    ).map(row => ({ id: String(row.id), title: String(row.title), kind: row.kind }));
  }

  appendSyncOp(kind: SyncOpKind, eventId: string): void {
    this.sql.query('INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES(?,?)').run(kind, eventId);
  }

  touchSyncOp(kind: SyncOpKind, eventId: string): void {
    this.sql.query('DELETE FROM sync_op_stream WHERE event_id=?').run(eventId);
    this.sql.query('INSERT INTO sync_op_stream(kind,event_id) VALUES(?,?)').run(kind, eventId);
  }

  maxSyncOpSeq(): number {
    const row = this.sql.query('SELECT MAX(seq) AS seq FROM sync_op_stream').get() as
      | { seq: number | null }
      | undefined;
    return Number(row?.seq ?? 0);
  }

  syncOpWindow(
    sinceSeq: number,
    limit: number,
    studyChanges: boolean,
  ): { ids: string[]; nextSeq: number; more: boolean } {
    const rows = this.sql
      .query(
        `SELECT seq,event_id AS id FROM sync_op_stream WHERE seq>?${
          studyChanges ? '' : " AND kind<>'study'"
        } ORDER BY seq LIMIT ?`,
      )
      .all(sinceSeq, limit + 1) as Array<{ seq: number; id: string }>;
    if (!rows.length) return { ids: [], nextSeq: sinceSeq, more: false };
    const page = rows.slice(0, limit);
    return {
      ids: page.map(row => String(row.id)),
      nextSeq: Number(page[page.length - 1]!.seq),
      more: rows.length > limit,
    };
  }

  readSyncOpCursor(deviceId: string, indexId: string): number {
    const row = this.sql
      .query('SELECT seq FROM sync_op_peer_cursor WHERE device_id=? AND index_id=?')
      .get(deviceId, indexId) as { seq: number } | undefined;
    return row ? Number(row.seq) : 0;
  }

  writeSyncOpCursor(deviceId: string, indexId: string, seq: number, now = Date.now()): void {
    if (!Number.isSafeInteger(seq) || seq < 0) return;
    this.sql
      .query(`INSERT INTO sync_op_peer_cursor(device_id,index_id,seq,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(device_id,index_id) DO UPDATE SET seq=MAX(seq,excluded.seq),updated_at=excluded.updated_at`)
      .run(deviceId, indexId, seq, now);
  }

  readSyncOpMaxSeq(): number | null {
    const row = this.sql.query('SELECT MAX(seq) AS seq FROM sync_op_stream').get() as
      | { seq: number | null }
      | undefined;
    return row?.seq === null || row?.seq === undefined ? null : Number(row.seq);
  }

  readSyncOpStreamRows(sinceSeq: number, bound: number, studyChanges: boolean): SyncOpStreamRow[] {
    return this.sql
      .query(
        `SELECT seq,event_id,kind FROM sync_op_stream WHERE seq>?${
          studyChanges ? '' : " AND kind<>'study'"
        } ORDER BY seq LIMIT ?`,
      )
      .all(sinceSeq, bound) as SyncOpStreamRow[];
  }

  readSyncOpReviewRows(ids: string[]): SyncOpReviewLogRow[] {
    if (!ids.length) return [];
    return this.sql
      .query(
        `SELECT event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at
         FROM hist.review_log WHERE event_id IN(SELECT value FROM json_each(?))
           AND event_id NOT IN (SELECT substr(key,length('clearRatingResolved:')+1)
             FROM settings WHERE key GLOB 'clearRatingResolved:*')`,
      )
      .all(JSON.stringify(ids)) as SyncOpReviewLogRow[];
  }

  readSyncOpReadingRows(ids: string[]): SyncOpReadingLogRow[] {
    if (!ids.length) return [];
    return this.sql
      .query(
        `SELECT event_id,node_id,reviewed_at,action,before_state,after_state,undone_at
         FROM hist.reading_log WHERE event_id IN(SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids)) as SyncOpReadingLogRow[];
  }

  readSyncOpStudyRows(session: string, ids: string[]): SyncOpStudyOperationRow[] {
    if (!ids.length) return [];
    return this.sql
      .query(
        `SELECT event_id,node_id,reviewed_at,before_state,after_state
         FROM hist.study_operations WHERE session_id=? AND event_id IN(SELECT value FROM json_each(?))`,
      )
      .all(session, JSON.stringify(ids)) as SyncOpStudyOperationRow[];
  }

  readSyncOpMemoryRows(ids: string[]): SyncOpMemoryEventRow[] {
    if (!ids.length) return [];
    return this.sql
      .query(
        `SELECT event_id,scope,a_id,b_id,state,payload,updated_at FROM memory_events
         WHERE event_id IN(SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids)) as SyncOpMemoryEventRow[];
  }

  /** 汇总一次事件流计划所需的窗口行与日志行，分页、过滤、排序与校验由共享 Rust 决定。 */
  planSyncOpsStreamInput(request: SyncOpsStreamPlanRequest): SyncOpsStreamPlanInput {
    const validSince = Number.isSafeInteger(request.sinceSeq) && request.sinceSeq >= 0;
    const bound =
      Number.isSafeInteger(request.limit) && request.limit >= 1 ? Math.min(request.limit, MAX_STREAM_LIMIT) + 1 : 0;
    const streamRows =
      validSince && bound > 0 ? this.readSyncOpStreamRows(request.sinceSeq, bound, request.studyChanges) : [];
    const ids = [...new Set(streamRows.map(row => String(row.event_id)))].slice(0, MAX_STREAM_LIMIT);
    const scheduleIds = ids.filter(id => id.startsWith(SCHEDULE_PREFIX));
    const priorityIds = scheduleIds.filter(id => id.startsWith(PRIORITY_PREFIX));
    const memoryIds = ids.filter(id => id.startsWith(MEMORY_PREFIX));
    return {
      ...request,
      streamRows,
      reviewRows: this.readSyncOpReviewRows(ids),
      readingRows: this.readSyncOpReadingRows(ids),
      scheduleRows: scheduleIds.length ? this.readSyncOpStudyRows(SCHEDULE_SESSION, scheduleIds) : [],
      priorityRows: priorityIds.length ? this.readSyncOpStudyRows(PRIORITY_SESSION, priorityIds) : [],
      memoryRows: memoryIds.length ? this.readSyncOpMemoryRows(memoryIds) : [],
    };
  }

  getReviewSchedule(nodeId: string): { state: string; due_at: number; stage: number } | undefined {
    return this.sql.query('SELECT state,due_at,stage FROM review_cards WHERE node_id=?').get(nodeId) as
      | { state: string; due_at: number; stage: number }
      | undefined;
  }

  updateReviewSchedule(input: {
    nodeId: string;
    state: string;
    dueAt: number;
    stage: number;
    dayLearning: number;
    learningStep: number;
    algorithmVersion: string | null;
    updatedAt: number;
  }): void {
    this.sql
      .query(
        'UPDATE review_cards SET state=?,due_at=?,stage=?,day_learning=?,learning_step=?,algorithm_version=COALESCE(?,algorithm_version),revision=revision+1,updated_at=? WHERE node_id=?',
      )
      .run(
        input.state,
        input.dueAt,
        input.stage,
        input.dayLearning,
        input.learningStep,
        input.algorithmVersion,
        input.updatedAt,
        input.nodeId,
      );
  }

  getReadingState(nodeId: string):
    | {
        node_id: string;
        enabled: number;
        due_at: number;
        interval_ms: number;
        reps: number;
        last_read_at: number | null;
        buried_until: number;
        reading_position: number;
        revision: number;
      }
    | undefined {
    return this.sql.query('SELECT * FROM reading_state WHERE node_id=?').get(nodeId) as
      | {
          node_id: string;
          enabled: number;
          due_at: number;
          interval_ms: number;
          reps: number;
          last_read_at: number | null;
          buried_until: number;
          reading_position: number;
          revision: number;
        }
      | undefined;
  }

  getReviewEnabled(nodeId: string): number | undefined {
    const row = this.sql.query('SELECT enabled FROM review_cards WHERE node_id=?').get(nodeId) as
      | { enabled: number }
      | undefined;
    return row?.enabled;
  }

  updateReadingSchedule(next: number[], nodeId: string): void {
    this.sql
      .query(
        'UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,last_read_at=?,enabled=?,revision=revision+1 WHERE node_id=?',
      )
      .run(...next, nodeId);
  }

  getReadingScheduleSummary(
    nodeId: string,
  ): { due_at: number; interval_ms: number; reps: number; last_read_at: number; enabled: number } | undefined {
    return this.sql
      .query('SELECT due_at,interval_ms,reps,last_read_at,enabled FROM reading_state WHERE node_id=?')
      .get(nodeId) as
      | { due_at: number; interval_ms: number; reps: number; last_read_at: number; enabled: number }
      | undefined;
  }

  getReviewState(nodeId: string): number | undefined {
    const row = this.sql.query('SELECT state FROM review_cards WHERE node_id=?').get(nodeId) as
      | { state: number }
      | undefined;
    return row?.state;
  }

  getReadingLastReadAt(nodeId: string): number {
    const row = this.sql.query('SELECT last_read_at FROM reading_state WHERE node_id=?').get(nodeId) as
      | { last_read_at: number }
      | undefined;
    return Number(row?.last_read_at || 0);
  }

  upsertSyncedAsset(id: string, filename: string, mime: string, size: number, relativePath: string): void {
    this.sql
      .query(`INSERT INTO assets(id,filename,mime,size,relative_path) VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET mime=excluded.mime,size=excluded.size,relative_path=excluded.relative_path`)
      .run(id, filename, mime, size, relativePath);
  }

  listLegacyDecisions(): Array<{ file: string; choice: unknown }> {
    return this.sql
      .query("SELECT key,value FROM settings WHERE key GLOB 'syncResolution:*'")
      .all()
      .map(row => ({
        file: String(row.key).slice('syncResolution:'.length),
        choice: JSON.parse(String(row.value)).choice,
      }));
  }

  hasDirtyContent(): boolean {
    return Boolean(this.sql.query('SELECT 1 FROM sync_content_dirty LIMIT 1').get());
  }

  pendingSyncCounts(): {
    bytes?: number;
    clearPending?: number;
    clearDisputes?: number;
    clearRatings?: number;
    dirty: number;
    staged: number;
    pending: number;
  } {
    const count = (query: string) => Number(this.sql.query(query).get()?.n) || 0;
    return {
      clearPending: count(
        "SELECT count(*) AS n FROM settings WHERE key GLOB 'clearAfter:*' OR key GLOB 'clearRatingWaiting:*' OR (key GLOB 'clearMarkerPending:*' AND json_extract(value,'$.disputed')=0)",
      ),
      clearDisputes: count(
        "SELECT count(*) AS n FROM settings WHERE key GLOB 'clearRatingDispute:*' OR (key GLOB 'clearMarkerPending:*' AND json_extract(value,'$.disputed')=1)",
      ),
      clearRatings: count("SELECT count(*) AS n FROM settings WHERE key GLOB 'clearRatingPending:*'"),
      bytes:
        count(`SELECT coalesce(sum(length(cast(title || content || answer AS blob))),0) AS n
        FROM sync_content_dirty d JOIN nodes n ON n.id=d.node_id`) +
        count("SELECT sum(length(cast(value AS blob))) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'") +
        count(`SELECT sum(length(cast(v.value AS blob))) AS n FROM sync_content_pending p
          JOIN sync_content_local l ON l.node_id=p.node_id JOIN sync_content_versions v ON v.version_id=l.version_id`),
      dirty: count('SELECT count(*) AS n FROM sync_content_dirty'),
      staged: count("SELECT count(*) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'"),
      pending: count('SELECT count(*) AS n FROM sync_content_pending'),
    };
  }

  rememberScheduleConflict(
    detail: {
      opId: string;
      opAt: number;
      nodeId: string;
      incoming: unknown;
      local?: { id?: string } | null;
      localAt?: number;
    },
    peer = '',
    file?: string,
    peerDeviceId = '',
  ): void {
    const stamp = (() => {
      const date = new Date(Number(detail.opAt));
      return (Number.isFinite(date.getTime()) ? date : new Date(0)).toISOString().replace(/[:.]/g, '-');
    })();
    const id = createHash('sha256')
      .update(JSON.stringify([detail.opId, detail.local?.id, detail.localAt]))
      .digest('hex')
      .slice(0, 20);
    const targetFile = file ?? `${stamp}_${id}.json`;
    if (!/^[0-9TZ-]+_[a-f0-9]{20}\.json$/.test(targetFile) || !detail?.nodeId || !detail.incoming) return;
    const key = 'syncConflictRecord:' + targetFile;
    const previous = this.sql.getSetting(key) as { peer?: string; peerDeviceId?: string } | null;
    if (previous) {
      const next = { ...previous };
      let changed = false;
      if (peer && !previous.peer) {
        next.peer = peer;
        changed = true;
      }
      if (peerDeviceId && !previous.peerDeviceId) {
        next.peerDeviceId = peerDeviceId;
        changed = true;
      }
      if (changed) this.sql.setSetting(key, next);
      return;
    }
    this.sql.setSetting(key, {
      file: targetFile,
      at: detail.opAt,
      peer,
      ...(peerDeviceId ? { peerDeviceId } : {}),
      detail,
      archived: false,
    });
  }
}
