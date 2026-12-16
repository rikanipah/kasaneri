/** 分页拉取内容版本及附件，持久化进度后发送接收回执。 */
import { t } from '../../core/i18n';
import type { SyncPendingItem } from '../../core/model';
import { CONTENT_BATCH_SIZE, isVersionId, type ContentVersion } from '../content-sync';
import { CONTENT_ASSET_CHUNK, CONTENT_ASSET_PATH } from '../content-sync';

export const CONTENT_CAPABILITIES = {
  readingPoints: 1,
  contentVersions: 1,
  contentAssets: 1,
  contentAnchorRanges: 1,
  contentSeq: 1,
  contentAck: 1,
};
export const CONTENT_IDS_PATH = '/sync/content/ids';
export const CONTENT_READ_PATH = '/sync/content/read';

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

async function pullVersions(
  ids: string[],
  post: <T = unknown>(path: string, payload: unknown) => Promise<T>,
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
): Promise<number> {
  if (!ids.length) return 0;
  const missing = await call<string[]>('syncContentMissing', { ids });
  if (!missing.length) return 0;
  const response = await post<{ versions?: ContentVersion[] }>(CONTENT_READ_PATH, { ids: missing });
  const versions: ContentVersion[] | undefined = response?.versions;
  if (
    !Array.isArray(versions) ||
    versions.length !== missing.length ||
    versions.some((version, index) => version?.id !== missing[index])
  ) {
    throw Error(t('对端未返回所请求的卡片版本。'));
  }
  await call('syncContentReceive', { versions });
  return versions.length;
}

export async function pullContentVersions(
  post: <T = unknown>(path: string, payload: unknown) => Promise<T>,
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
  supportsAssets = false,
  seqDeviceId?: string,
  acknowledgeAsDeviceId?: string,
): Promise<{
  received: number;
  applied: number;
  merged: number;
  conflicts: number;
  structureConflicts?: number;
  pending: number;
  attachments: number;
  waiting: SyncPendingItem[];
}> {
  let received = 0;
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
      received += await pullVersions(
        entries.map((entry: { id: string }) => entry.id),
        post,
        call,
      );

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
      received += await pullVersions(ids, post, call);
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
    applied,
    merged,
    attachments,
    conflicts: report.conflicts,
    structureConflicts: report.structureConflicts,
    pending: report.pending,
    waiting: report.waiting ?? [],
  };
}
