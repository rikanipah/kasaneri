/** 分页拉取内容版本及附件，持久化进度后发送接收回执。 */
import {
  mobileCacheCheck,
  mobileAttachmentPath,
  mobileTextPath,
  receiveMobileAttachment,
  receiveMobileText,
} from './mobile-attachment';
import { receiveImageText } from './image-text';
import type { SyncRequest } from './sync-request';
import { CARD_HISTORY_PATH } from './card-history-transport';
import { POINTS_PAGE_BYTES, POINTS_PATH, POINTS_PUSH_PATH } from './point-transport';
import { t } from '../../core/i18n';
import type { SyncPendingItem } from '../../core/model';
import {
  CONTENT_BATCH_SIZE,
  isVersionId,
  type ContentVersion,
  type DeletionReceipt,
  type DeletionReceiptReason,
} from '../content-sync';
import { ASCENDING_TODO_PRIORITY_SCALE } from '../../core/priority-queue';
import { normalizeOriginDeviceName } from '../store';
import { CONTENT_ASSET_CHUNK, CONTENT_ASSET_PATH, deletionRequest } from '../content-sync';

export const CONTENT_CAPABILITIES = {
  readingPoints: 1,
  readingPointsPush: 1,
  contentVersions: 1,
  contentAssets: 1,
  contentAnchorRanges: 1,
  contentSeq: 1,
  contentAck: 1,
  cardHistory: 1,
};
export function contentCapabilities(allowed: boolean, priorityScale: unknown) {
  if (!allowed) return {};
  const deletion = priorityScale === ASCENDING_TODO_PRIORITY_SCALE ? 1 : undefined;
  return {
    ...CONTENT_CAPABILITIES,
    imageText: deletion,
    imageLayout: deletion,
    mobileText: deletion,
    contentDelete: deletion,
    contentDeleteHistory: deletion,
  };
}
export const CONTENT_IDS_PATH = '/sync/content/ids';
export const CONTENT_READ_PATH = '/sync/content/read';
export const CONTENT_DELETE_PATH = '/sync/content/delete';
export const BRANCH_PATH = '/sync/content/restore-branch';
export const DELETE_BRANCH_PATH = '/sync/content/delete-branch';
export function contentRequestLimit(path?: string) {
  if (path === mobileAttachmentPath || path === mobileTextPath || path === BRANCH_PATH || path === DELETE_BRANCH_PATH)
    return 512 * 1024;
  return path === POINTS_PUSH_PATH ? POINTS_PAGE_BYTES + 32768 : 32768;
}
export function isContentChange(
  path?: string,
): path is
  | typeof mobileAttachmentPath
  | typeof mobileTextPath
  | typeof CONTENT_DELETE_PATH
  | '/sync/content/image-text' {
  return (
    path === mobileAttachmentPath ||
    path === mobileTextPath ||
    path === '/sync/content/image-text' ||
    path === CONTENT_DELETE_PATH
  );
}
const contentPaths = new Set([
  BRANCH_PATH,
  DELETE_BRANCH_PATH,
  mobileAttachmentPath,
  mobileTextPath,
  '/sync/content/ack',
  '/sync/content/image-text',
  POINTS_PATH,
  POINTS_PUSH_PATH,
  CONTENT_IDS_PATH,
  CONTENT_READ_PATH,
  CONTENT_ASSET_PATH,
  CONTENT_DELETE_PATH,
  CARD_HISTORY_PATH,
]);
export const isContentPath = (path: string | undefined) => !!path && contentPaths.has(path);

// 删除及原样恢复要求双方明确声明使用当前优先度方向。
export function readContentDeletion(payload: {
  priorityScale?: unknown;
  deletion?: unknown;
  restore?: unknown;
  historyDigest?: unknown;
}) {
  if (payload.priorityScale !== ASCENDING_TODO_PRIORITY_SCALE) return null;
  return deletionRequest(payload.deletion, payload.restore, payload.historyDigest);
}

export type DeletionReport = {
  receipt: DeletionReceipt;
  editMirrorId?: string;
  historyDigest?: string;
  reason?: DeletionReceiptReason;
};

export function deletionReply(
  { receipt, editMirrorId, historyDigest, reason }: DeletionReport,
  checkEditMirror: unknown,
  includeReason?: unknown,
) {
  const base: DeletionReceipt = {
    nodeId: receipt.nodeId,
    deletionId: receipt.deletionId,
    status: receipt.status,
    headId: receipt.headId,
    ...(receipt.moved === undefined ? {} : { moved: receipt.moved }),
  };
  const withHistory = historyDigest ? { ...base, historyDigest } : base;
  const result = includeReason === true && reason !== undefined ? { ...withHistory, reason } : withHistory;
  if (checkEditMirror === true && base.status === 'conflict' && base.headId === null && isVersionId(editMirrorId))
    return { ...result, editMirrorId };
  return result;
}

export const ASSET_PARALLEL_CHUNKS = 3;

type ApplyReport = {
  applied: number;
  merged: number;
  conflicts: number;
  structureConflicts?: number;
  pending: number;
  missingAssets: string[];
  waiting?: SyncPendingItem[];
};

type AssetChunk = { filename: string; mime: string; size: number; offset: number; data: string };

export async function pullAsset(
  id: string,
  post: <T = unknown>(path: string, payload: unknown) => Promise<T>,
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
): Promise<boolean> {
  let offset = 0;
  try {
    offset = Number((await call<{ offset: number } | null>('syncContentAssetResume', { id }))?.offset) || 0;
  } catch {
    offset = 0;
  }
  const inflight = new Map<number, Promise<{ chunk: AssetChunk | null } | { error: unknown }>>();
  try {
    const first = await post<{ chunk?: AssetChunk | null }>(CONTENT_ASSET_PATH, { id, offset });
    if (!first?.chunk) return false;
    const size = Number(first.chunk.size);
    const accepted = await call<{ nextOffset: number; done: boolean }>('syncContentAssetReceive', {
      id,
      chunk: first.chunk,
    });
    if (accepted.done) return true;
    const offsets: number[] = [];
    for (let at = accepted.nextOffset; at < size; at += CONTENT_ASSET_CHUNK) offsets.push(at);
    let next = 0;
    const prefetch = () => {
      while (inflight.size < ASSET_PARALLEL_CHUNKS && next < offsets.length) {
        const at = offsets[next++];

        inflight.set(
          at,
          post<{ chunk: AssetChunk | null } | undefined>(CONTENT_ASSET_PATH, { id, offset: at }).then(
            payload => ({ chunk: payload?.chunk ?? null }),
            (error: unknown) => ({ error }),
          ),
        );
      }
    };
    for (const at of offsets) {
      prefetch();
      const result = await inflight.get(at)!;
      inflight.delete(at);
      if ('error' in result) throw result.error;
      const { chunk } = result;

      if (!chunk) return false;
      const step = await call<{ nextOffset: number; done: boolean }>('syncContentAssetReceive', { id, chunk });
      if (step.done) return true;
    }
    return false;
  } finally {
    inflight.clear();
    await call('syncContentAssetAbort', { id });
  }
}

// 原设备名只保留规范化后的显示名；缺失或无效时保持未知，不按当前对端补写。
function withOriginDeviceName(version: ContentVersion): ContentVersion {
  const originDeviceName = normalizeOriginDeviceName(version.originDeviceName);
  if (originDeviceName)
    return version.originDeviceName === originDeviceName ? version : { ...version, originDeviceName };
  if (version.originDeviceName === undefined) return version;
  const { originDeviceName: _dropped, ...rest } = version;
  return rest;
}

async function pullVersions(
  ids: string[],
  post: <T = unknown>(path: string, payload: unknown) => Promise<T>,
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
): Promise<string[]> {
  if (!ids.length) return [];
  const missing = await call<string[]>('syncContentMissing', { ids });
  if (!missing.length) return [];
  const response = await post<{ versions?: ContentVersion[] }>(CONTENT_READ_PATH, {
    ids: missing,
    includeOrigin: true,
  });
  const versions: ContentVersion[] | undefined = response?.versions;
  if (
    !Array.isArray(versions) ||
    versions.length !== missing.length ||
    versions.some((version, index) => version?.id !== missing[index])
  ) {
    throw Error(t('对端未返回所请求的卡片版本。'));
  }
  await call('syncContentReceive', { versions: versions.map(withOriginDeviceName) });
  return versions.map(version => version.id);
}

export async function pullContentVersions(
  post: <T = unknown>(path: string, payload: unknown) => Promise<T>,
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
  supportsAssets = false,
  seqDeviceId?: string,
  acknowledgeAsDeviceId?: string,
): Promise<{
  received: number;
  receivedIds: string[];
  applied: number;
  merged: number;
  conflicts: number;
  structureConflicts?: number;
  pending: number;
  attachments: number;
  waiting: SyncPendingItem[];
  peerIndexId: string;
  peerIds: string[];
  appliedIds: string[];
}> {
  let received = 0;
  const receivedIds: string[] = [];
  const peerIds: string[] = [];
  const seenPeerIds = new Set<string>();
  const collectPeerIds = (ids: string[]) => {
    for (const id of ids) {
      if (seenPeerIds.has(id)) continue;
      seenPeerIds.add(id);
      peerIds.push(id);
    }
  };
  let indexId = '';
  let since = 0;
  if (seqDeviceId) {
    const probe = await post<{ indexId?: unknown }>(CONTENT_IDS_PATH, { since: Number.MAX_SAFE_INTEGER });
    indexId = typeof probe?.indexId === 'string' ? probe.indexId : '';
    if (indexId) since = await call<number>('syncContentPeerSeq', { deviceId: seqDeviceId, indexId });
  }
  if (indexId) {
    for (;;) {
      const page = await post<{
        indexId?: unknown;
        entries?: Array<{ id: string; seq: number }>;
        more?: unknown;
        lastSeq?: unknown;
      }>(CONTENT_IDS_PATH, { since });
      if (page?.indexId !== indexId) throw Error(t('对端的卡片版本索引已重建，请再同步一次。'));
      const entries: unknown = page?.entries;
      if (
        !Array.isArray(entries) ||
        entries.length > CONTENT_BATCH_SIZE ||
        entries.some(
          (entry, index) =>
            !entry ||
            !isVersionId(entry.id) ||
            !Number.isSafeInteger(entry.seq) ||
            entry.seq <= since ||
            (index > 0 && entry.seq <= entries[index - 1].seq),
        ) ||
        typeof page.more !== 'boolean' ||
        (!entries.length && page.more) ||
        page.lastSeq !== (entries.length ? entries[entries.length - 1].seq : since)
      ) {
        throw Error(t('对端返回的卡片版本分页无效。'));
      }
      if (!entries.length) break;
      collectPeerIds(entries.map((entry: { id: string }) => entry.id));
      const fetched = await pullVersions(
        entries.map((entry: { id: string }) => entry.id),
        post,
        call,
      );
      received += fetched.length;
      receivedIds.push(...fetched);

      since = entries[entries.length - 1].seq;
      await call('syncContentPeerSeqSave', { deviceId: seqDeviceId, indexId, seq: since });
      if (!page.more) break;
    }
  } else {
    let after: string | null = null;
    do {
      const page: { ids?: string[]; nextAfter: string | null } = await post<{
        ids?: string[];
        nextAfter: string | null;
      }>(CONTENT_IDS_PATH, { after });
      const ids: unknown = page?.ids;
      if (
        !Array.isArray(ids) ||
        ids.length > CONTENT_BATCH_SIZE ||
        ids.some((id, index) => !isVersionId(id) || id <= (index ? ids[index - 1] : (after ?? ''))) ||
        (page.nextAfter !== null && (!ids.length || page.nextAfter !== ids[ids.length - 1]))
      ) {
        throw Error(t('对端返回的卡片版本分页无效。'));
      }
      collectPeerIds(ids);
      const fetched = await pullVersions(ids, post, call);
      received += fetched.length;
      receivedIds.push(...fetched);
      after = page.nextAfter;
    } while (after !== null);
  }
  let report = await call<ApplyReport>('syncContentApply');
  let applied = report.applied,
    merged = report.merged,
    attachments = 0;
  const attempted = new Set<string>();
  while (supportsAssets) {
    const needed = report.missingAssets.filter(id => !attempted.has(id));
    if (!needed.length) break;
    let downloaded = 0;
    for (const id of needed) {
      attempted.add(id);
      if (await pullAsset(id, post, call)) downloaded++;
    }
    if (!downloaded) break;
    attachments += downloaded;
    report = await call<ApplyReport>('syncContentApply');
    applied += report.applied;
    merged += report.merged;
  }
  if (indexId && acknowledgeAsDeviceId && report.conflicts === 0) {
    const receipt = await post<{ ok?: unknown }>('/sync/content/ack', {
      deviceId: acknowledgeAsDeviceId,
      indexId,
      seq: since,
    });
    if (receipt?.ok !== true) throw Error('内容版本接收回执未被接受');
  }
  return {
    received,
    receivedIds,
    applied,
    merged,
    attachments,
    conflicts: report.conflicts,
    structureConflicts: report.structureConflicts,
    pending: report.pending,
    waiting: report.waiting ?? [],
    peerIndexId: indexId,
    peerIds,
    appliedIds:
      report.conflicts === 0 &&
      report.pending === 0 &&
      !report.structureConflicts &&
      !(report.waiting && report.waiting.length)
        ? receivedIds.slice()
        : [],
  };
}

export function contentListRequest({ since, after }: { since?: unknown; after?: unknown }) {
  if (since !== undefined) {
    return typeof since === 'number' && Number.isSafeInteger(since) && since >= 0 ? { since } : null;
  }
  return after == null || isVersionId(after) ? { after: after ?? null } : null;
}

export async function receiveContentChange(
  path: string,
  payload: SyncRequest,
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
) {
  if (path === mobileAttachmentPath)
    return payload.priorityScale === ASCENDING_TODO_PRIORITY_SCALE ? receiveMobileAttachment(payload, call) : null;
  if (path === mobileTextPath)
    return payload.priorityScale === ASCENDING_TODO_PRIORITY_SCALE ? receiveMobileText(payload, call) : null;
  if (path === '/sync/content/image-text') {
    return payload.priorityScale === ASCENDING_TODO_PRIORITY_SCALE ? receiveImageText(payload, call) : null;
  }
  if (path !== CONTENT_DELETE_PATH) return null;
  const request = readContentDeletion(payload);
  if (!request) return null;
  const report = await call<DeletionReport>('syncContentDelete', request);
  return deletionReply(report, payload.checkEditMirror, payload.includeReason);
}

export async function readContentRequest(
  path: string | undefined,
  payload: SyncRequest,
  secret: string,
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
) {
  if (path === CONTENT_IDS_PATH) {
    const request = contentListRequest(payload);
    return request ? call('syncContentList', request) : null;
  }
  if (path === CONTENT_ASSET_PATH) {
    const { id, offset } = payload;
    if (payload.ids !== undefined) return mobileCacheCheck(payload, secret, call);
    return isVersionId(id) && typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0
      ? { chunk: await call('syncContentAssetRead', { id, offset }) }
      : null;
  }
  const ids = payload.ids;
  if (path !== CONTENT_READ_PATH || !Array.isArray(ids) || ids.length > CONTENT_BATCH_SIZE || !ids.every(isVersionId))
    return null;
  const versions = await call<ContentVersion[]>('syncContentRead', { ids });
  // 旧客户端严格校验版本字段，只有显式声明支持时才传递来源。
  return {
    versions:
      payload.includeOrigin === true
        ? versions.map(withOriginDeviceName)
        : versions.map(({ originDeviceName: _name, ...v }) => v),
  };
}
