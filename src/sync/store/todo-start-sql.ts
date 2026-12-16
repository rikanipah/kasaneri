/** 同步新建卡的待办初始排程，已有排程和已清除的身份永不接受旧种子重放。 */
import type { Repository } from '../../core/model';

export function insertTodoStart(db: Repository, id: string, due: number): boolean {
  return db.query('INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) VALUES(?,?,1)').run(id, due).changes > 0;
}
