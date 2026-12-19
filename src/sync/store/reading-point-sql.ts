/** 从点列表和事件历史分别按索引取卡号。删除后主列表可能为空，仍须发送删除凭据。 */
import type { Repository } from '../../core/model';

const pageKeys = 'SELECT key FROM settings WHERE key>? AND key<? ORDER BY key LIMIT ?';
type PointKeyReader = {
  readonly query: (sql: typeof pageKeys) => Pick<ReturnType<Repository['query']>, 'all'>;
};

export function readingPointCardIds(db: PointKeyReader, after: string, limit: number) {
  const ids = new Set<string>();
  for (const prefix of ['cardReadingPoints:', 'syncPointHistoryV1:']) {
    const rows = db.query(pageKeys).all(prefix + after, prefix.slice(0, -1) + ';', limit);
    for (const row of rows) ids.add(String(row.key).slice(prefix.length));
  }
  return [...ids].sort().slice(0, limit);
}
