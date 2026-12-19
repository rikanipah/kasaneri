/** 定位历史大表当前所在的库，让旧版迁移语句在已分库的资料库上也能安全重放。 */
import type { StatementSync } from 'node:sqlite';

const historyTable = "SELECT 1 FROM hist.sqlite_schema WHERE type='table' AND name=?";

/** 该表是否已经迁入历史库；`CREATE INDEX` 不能跨库建，已迁走时跳过旧版索引语句。 */
export function inHistory(
  repository: { query(sql: typeof historyTable): Pick<StatementSync, 'get'> },
  name: string,
): boolean {
  return Boolean(repository.query(historyTable).get(name));
}
