/** 同步只交换裁决凭据。完整事实与可重算基线始终留在本机。 */
import type { SelectReader } from './ops-sql';

const clearExchangeSql = 'SELECT key,value FROM settings WHERE key GLOB ? ORDER BY key';
export function readClearExchange(
  db: SelectReader<typeof clearExchangeSql, 'all'>,
  prefix: 'clearRatingExchange:' | 'clearRatingWaiting:',
) {
  return db.query(clearExchangeSql).all(prefix + '*') as Array<{
    key: string;
    value: string;
  }>;
}

type WaitingKey = `clearRatingWaiting:${string}`;
export function removeClearWaiting(
  db: {
    query(sql: 'DELETE FROM settings WHERE key=?'): { run(key: WaitingKey): { changes: number | bigint } };
  },
  key: WaitingKey,
) {
  return db.query('DELETE FROM settings WHERE key=?').run(key).changes === 1;
}
