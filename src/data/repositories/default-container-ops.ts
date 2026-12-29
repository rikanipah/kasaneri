/** 仓储层固定默认容器兜底归属辅助函数。 */
import { DEFAULT_SYSTEM_FOLDER_ID } from '../../core/model';
import { latestSystemCardParent, latestZoneMembership } from '../../sync/op-reducers';
import type { SqlCore } from '../connection';

export function resolveSystemFallbackFolder(
  _sql: Pick<SqlCore, 'getSetting'>,
  explicit?: string,
  parentFolder?: string,
  membershipFolder?: string,
): string {
  return explicit || parentFolder || membershipFolder || DEFAULT_SYSTEM_FOLDER_ID;
}

export function ensureSystemCardOp(sql: SqlCore, id: string, explicitFolderId?: string): void {
  if (sql.query('SELECT 1 FROM system_cards WHERE node_id=?').get(id)) return;
  const membership = latestZoneMembership(sql, 'system_card', id);
  const parent = latestSystemCardParent(sql, id);
  const folderId = resolveSystemFallbackFolder(sql, explicitFolderId, parent?.folderId, membership?.containerId);
  sql
    .query(`INSERT OR IGNORE INTO system_cards(node_id,folder_id,position,updated_at,parent_card_id)
      SELECT id,?,COALESCE(?,position),?,? FROM nodes WHERE id=? AND kind='material' AND deleted_at IS NULL`)
    .run(folderId, membership?.position ?? null, Date.now(), parent?.id ?? null, id);
}
