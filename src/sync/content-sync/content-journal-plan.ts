/** 内容日志只读计划：将分页、缺失、版本读取与游标判断交给共享 Rust，TS 只负责读取行与应用游标写入。 */
import { callRustDomain } from '../../core/rust-core';
import { t } from '../../core/i18n';
import type { Repository } from '../../core/model';
import { fromRow } from './content-rows';
import { CONTENT_BATCH_SIZE, type ContentVersion } from './content-versions';
import {
  readExistingVersionIds,
  readPeerSeqRow,
  readVersionIdsAfter,
  readVersionsByIds,
  readVersionsSince,
  writePeerSeq,
} from '../store';

type ContentPagePlan = { ids: string[]; nextAfter: string | null };
type ContentSincePlan = { entries: Array<{ id: string; seq: number }>; more: boolean; lastSeq: number };
type ContentSavePeerSeqPlan = { write: boolean; deviceId?: string; indexId?: string; seq?: number };

function contentPlan<T>(op: string, args: object, invalidKey: string): T {
  try {
    return callRustDomain<T>(op, args);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('无效的输入参数：')) throw Error(t(invalidKey));
    throw error;
  }
}

export function planContentVersionIds(repository: Repository, after: string | null, limit: number): ContentPagePlan {
  const pageValid = Number.isInteger(limit) && limit >= 1 && limit <= CONTENT_BATCH_SIZE;
  const rows =
    pageValid && (after === null || typeof after === 'string')
      ? readVersionIdsAfter(repository, after ?? '', limit + 1)
      : [];
  return contentPlan<ContentPagePlan>('planContentVersionIds', { after, limit, rows }, '卡片版本分页参数无效。');
}

export function planContentListSince(repository: Repository, since: number, limit: number): ContentSincePlan {
  const pageValid = Number.isInteger(limit) && limit >= 1 && limit <= CONTENT_BATCH_SIZE;
  const bound = Number.isSafeInteger(since) && since > 0 ? since : 0;
  const rows = pageValid ? readVersionsSince(repository, bound, limit + 1) : [];
  return contentPlan<ContentSincePlan>('planContentListSince', { since, limit, rows }, '卡片版本分页参数无效。');
}

export function planContentPeerSeq(repository: Repository, deviceId: string, indexId: string): number {
  const row = readPeerSeqRow(repository, deviceId) ?? null;
  return callRustDomain<number>('planContentPeerSeq', { deviceId, indexId, row });
}

export function planContentSavePeerSeq(deviceId: string, indexId: string, seq: number): ContentSavePeerSeqPlan {
  return callRustDomain<ContentSavePeerSeqPlan>('planContentSavePeerSeq', { deviceId, indexId, seq });
}

export function planContentMissing(repository: Repository, ids: readonly string[]): string[] {
  const batchValid = Array.isArray(ids) && ids.length <= CONTENT_BATCH_SIZE;
  const present = batchValid ? readExistingVersionIds(repository, JSON.stringify([...new Set(ids)])) : [];
  return contentPlan<string[]>(
    'planContentMissing',
    { ids: Array.isArray(ids) ? ids : null, present },
    '卡片版本编号批次无效。',
  );
}

export function planContentReadVersions(repository: Repository, ids: readonly string[]): ContentVersion[] {
  const batchValid = Array.isArray(ids) && ids.length <= CONTENT_BATCH_SIZE;
  const rows = batchValid ? readVersionsByIds(repository, JSON.stringify([...new Set(ids)])) : [];
  return contentPlan<ContentVersion[]>(
    'planContentReadVersions',
    { ids: Array.isArray(ids) ? ids : null, rows },
    '卡片版本编号批次无效。',
  );
}

export function writeContentPeerSeq(repository: Repository, plan: ContentSavePeerSeqPlan): void {
  if (plan.write && plan.deviceId !== undefined && plan.indexId !== undefined && plan.seq !== undefined)
    writePeerSeq(repository, plan.deviceId, plan.indexId, plan.seq);
}

export function contentVersionRows(rows: Parameters<typeof fromRow>[0][]): ContentVersion[] {
  return rows.map(fromRow);
}
