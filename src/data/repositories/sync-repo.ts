/** 同步仓储：承接同步事件游标流、冲突决策及排程状态读写。 */
import { createHash } from 'node:crypto';
import type { NodeKind } from '../../core/model';
import type { SqlCore } from '../connection';

export type SyncOpKind = 'review' | 'reading' | 'study' | 'memory' | 'retired';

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
    const previous = this.sql.getSetting(key) as { peer?: string } | null;
    if (previous) {
      if (peer && !previous.peer) this.sql.setSetting(key, { ...previous, peer });
      return;
    }
    this.sql.setSetting(key, { file: targetFile, at: detail.opAt, peer, detail, archived: false });
  }
}
