/** 渐进阅读仓储：承接阅读状态更新、阅读日志写入及阅读位置保存。 */
import type { SqlCore } from '../connection';

export class ReadingRepository {
  constructor(private readonly sql: SqlCore) {}

  applyReadingProgress(input: {
    nodeId: string;
    dueAt: number;
    interval: number;
    reps: number;
    now: number;
    enabled: number;
  }): { [key: string]: unknown } | undefined {
    this.sql
      .query(
        'UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,last_read_at=?,enabled=?,revision=revision+1 WHERE node_id=?',
      )
      .run(input.dueAt, input.interval, input.reps, input.now, input.enabled, input.nodeId);
    return this.sql.query('SELECT * FROM reading_state WHERE node_id=?').get(input.nodeId) as
      | { [key: string]: unknown }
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
}
