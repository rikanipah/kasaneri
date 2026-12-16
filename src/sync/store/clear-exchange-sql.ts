/** 同步只交换裁决凭据。完整事实与可重算基线始终留在本机。 */
import type { SqlQuery } from './ops-sql';

export function readClearExchange(db: SqlQuery, prefix: 'clearRatingExchange:' | 'clearRatingWaiting:') {
  return db.query('SELECT key,value FROM settings WHERE key GLOB ? ORDER BY key').all(prefix + '*') as Array<{
    key: string;
    value: string;
  }>;
}

export function removeClearWaiting(db: SqlQuery, key: string) {
  return db.query('DELETE FROM settings WHERE key=?').run(key).changes === 1;
}
