/** 将本地内容日志行解码为同步版本，并校验每页读取的版本集合。 */
import { t } from '../../core/i18n';
import { normalizeOriginDeviceName, readVersionGraph, readVersionsByIds } from '../store';
import { planContentInspect, planContentInspectHeads } from './content-journal-receive-plan';
import { CONTENT_BATCH_SIZE, isVersionId, type ContentVersion } from './content-versions';

export type StoredVersion = {
  version_id: string;
  node_id: string;
  parents: string;
  value: string;
  created_at: number;
  origin_name?: string | null;
};

export function fromRow(row: StoredVersion): ContentVersion {
  const originDeviceName = normalizeOriginDeviceName(row.origin_name);
  return {
    id: row.version_id,
    nodeId: row.node_id,
    parents: JSON.parse(row.parents),
    value: JSON.parse(row.value),
    createdAt: Number(row.created_at) || undefined,
    ...(originDeviceName ? { originDeviceName } : {}),
  };
}

export function versionIdBatch(ids: readonly string[]): string {
  if (!Array.isArray(ids) || ids.length > CONTENT_BATCH_SIZE || !ids.every(isVersionId)) {
    throw Error(t('卡片版本编号批次无效。'));
  }
  return JSON.stringify([...new Set(ids)]);
}

/** 只读版本图拓扑定位头版本，再读取并重建 head 正文；规则全部交给共享 Rust。 */
export function inspectStoredVersions(
  repository: Parameters<typeof readVersionGraph>[0] & Parameters<typeof readVersionsByIds>[0],
  nodeId: string,
) {
  const graph = readVersionGraph(repository, nodeId).map(row => ({
    id: String(row.version_id),
    nodeId: String(row.node_id),
    parents: JSON.parse(String(row.parents || '[]')) as string[],
    createdAt: Number(row.created_at),
  }));
  const { missing, headIds } = planContentInspect(nodeId, graph);
  const batchValid = Array.isArray(headIds) && headIds.length <= CONTENT_BATCH_SIZE;
  const rows = batchValid ? readVersionsByIds(repository, JSON.stringify([...new Set(headIds)])) : [];
  return { missing, ...planContentInspectHeads(nodeId, headIds, rows) };
}
