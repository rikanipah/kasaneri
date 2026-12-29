/** 内容版本接收与检查计划适配：批量读取有界状态交给共享 Rust，TS 只在原事务内落盘与解码行。 */
import { callRustDomain } from '../../core/rust-core';
import { t } from '../../core/i18n';
import type { Repository } from '../../core/model';
import { isVersionId, type ContentVersion } from './content-versions';
import { insertContentVersion, insertPendingNode, readClearedNodeIds, readExistingVersionIds } from '../store';

export type ContentReceiveWrite =
  | {
      type: 'insertVersion';
      versionId: string;
      nodeId: string;
      parentsJson: string;
      valueJson: string;
      createdAt: number;
      seq: number;
      originDeviceName: string | null;
    }
  | { type: 'setSetting'; key: string; value: unknown }
  | { type: 'insertPendingNode'; nodeId: string };

export type VersionGraphRow = { id: string; nodeId: string; parents: string[]; createdAt: number };
export type StoredVersionRowInput = {
  version_id: string;
  node_id: string;
  parents: string;
  value: string;
  created_at: number;
  origin_name?: string | null;
};

type ReceivePlan = { writes: ContentReceiveWrite[] };
type InspectPlan = { missing: string[]; headIds: string[] };
type InspectHeadsPlan = { heads: ContentVersion[] };

const INVALID_INPUT_PREFIX = '无效的输入参数：';
// 旧实现经 t() 输出的文案保留翻译；序号错误与内容校验底层错误保持原文。
const TRANSLATED_MESSAGES = new Set([
  '收到无效的卡片版本。',
  '收到无效的卡片内容。',
  '收到无效的提取锚点。',
  '卡片版本与校验值不一致。',
  '卡片版本编号批次无效。',
  '内容版本序号超出范围',
]);

function contentReceivePlan<T>(op: string, args: object): T {
  try {
    return callRustDomain<T>(op, args);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith(INVALID_INPUT_PREFIX)) {
      const inner = error.message.slice(INVALID_INPUT_PREFIX.length);
      if (TRANSLATED_MESSAGES.has(inner)) throw Error(t(inner));
    }
    throw error;
  }
}

/** 读取本批版本已存在、已清除节点与当前序号，由 Rust 一次性校验并给出写入清单。 */
export function planContentReceive(repository: Repository, versions: readonly ContentVersion[]): ContentReceiveWrite[] {
  const list = Array.isArray(versions) ? versions : [];
  const ids = list.map(version => version?.id).filter(isVersionId);
  const existing = ids.length
    ? readExistingVersionIds(repository, JSON.stringify([...new Set(ids)])).map(row => String(row.id))
    : [];
  const nodeIds = list
    .map(version => version?.nodeId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  const clearIds = nodeIds.length ? readClearedNodeIds(repository, JSON.stringify([...new Set(nodeIds)])) : [];
  return contentReceivePlan<ReceivePlan>('planContentReceive', {
    now: Date.now(),
    sequence: repository.getSetting('syncContentSequence') ?? null,
    existing,
    clearIds,
    versions,
  }).writes;
}

export function applyContentReceiveWrites(repository: Repository, writes: readonly ContentReceiveWrite[]): void {
  for (const write of writes) {
    switch (write.type) {
      case 'insertVersion':
        insertContentVersion(
          repository,
          write.versionId,
          write.nodeId,
          write.parentsJson,
          write.valueJson,
          write.createdAt,
          write.seq,
          write.originDeviceName ?? undefined,
        );
        break;
      case 'setSetting':
        repository.setSetting(write.key, write.value);
        break;
      case 'insertPendingNode':
        insertPendingNode(repository, write.nodeId);
        break;
    }
  }
}

export function planContentInspect(nodeId: string, rows: readonly VersionGraphRow[]): InspectPlan {
  return contentReceivePlan<InspectPlan>('planContentInspect', { nodeId, rows });
}

export function planContentInspectHeads(
  nodeId: string,
  ids: readonly string[],
  rows: readonly StoredVersionRowInput[],
): InspectHeadsPlan {
  return contentReceivePlan<InspectHeadsPlan>('planContentInspectHeads', { nodeId, ids, rows });
}
