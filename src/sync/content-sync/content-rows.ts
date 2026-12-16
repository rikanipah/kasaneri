/** 将本地内容日志行解码为同步版本，并校验每页读取的版本集合。 */
import { t } from '../../core/i18n';
import { CONTENT_BATCH_SIZE, isVersionId, type ContentVersion } from './content-versions';

export type StoredVersion = { version_id: string; node_id: string; parents: string; value: string; created_at: number };

export function fromRow(row: StoredVersion): ContentVersion {
  return {
    id: row.version_id,
    nodeId: row.node_id,
    parents: JSON.parse(row.parents),
    value: JSON.parse(row.value),
    createdAt: Number(row.created_at) || undefined,
  };
}

export const watchedColumns = [
  'kind',
  'parent_id',
  'source_id',
  'title',
  'content',
  'answer',
  'content_objects',
  'answer_objects',
  'anchor',
  'position',
  'priority',
  'deleted_at',
];
export function versionIdBatch(ids: readonly string[]): string {
  if (!Array.isArray(ids) || ids.length > CONTENT_BATCH_SIZE || !ids.every(isVersionId)) {
    throw Error(t('卡片版本编号批次无效。'));
  }
  return JSON.stringify([...new Set(ids)]);
}
