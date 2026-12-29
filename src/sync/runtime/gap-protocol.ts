/** 运行态对象级差距/回执索引：按 sharedId + deviceId 隔离，差距判定与并集计数委托共享 Rust 核心。 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rustSync } from '../rust-sync-client';

export interface DeviceGapReceipt {
  deviceId: string;
  indexId: string;
  confirmed: string[];
  pendingSend: string[];
  pendingReceive: string[];
  pendingApply: string[];
  at: number;
}
export interface LocalGapEvidence {
  indexId: string;
  confirmed: string[];
}
export interface DeviceGapSummary {
  deviceId: string;
  indexId: string;
  comparable: boolean;
  pendingSend: number | null;
  pendingReceive: number | null;
  pendingApply: number | null;
  unknown: boolean;
  pendingSendIds: string[];
  pendingReceiveIds: string[];
  pendingApplyIds: string[];
  at: number;
}
export interface GapSummary {
  sharedId: string;
  localIndexId: string;
  devices: DeviceGapSummary[];
  totals: {
    pendingSend: number;
    pendingReceive: number;
    pendingApply: number;
    totalUnion: number;
    unfinishedDevices: number;
    unknownDevices: number;
    complete: boolean;
  };
}
interface StoredLibrary { sharedId: string; devices: DeviceGapReceipt[]; }
interface PersistedGapIndex { schemaVersion: 1; libraries: StoredLibrary[]; }

const FILE_NAME = 'gap-index.json';
const SCHEMA_VERSION = 1;
const isObject = (v: unknown): v is object => typeof v === 'object' && v !== null && !Array.isArray(v);
const normalizeIds = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((id): id is string => typeof id === 'string' && id.length > 0))].sort() : [];

function normalizeReceipt(v: unknown): DeviceGapReceipt | null {
  if (!isObject(v)) return null;
  const row = v as { deviceId?: unknown; indexId?: unknown; confirmed?: unknown; pendingSend?: unknown; pendingReceive?: unknown; pendingApply?: unknown; at?: unknown };
  if (typeof row.deviceId !== 'string' || !row.deviceId || typeof row.indexId !== 'string') return null;
  return {
    deviceId: row.deviceId,
    indexId: row.indexId,
    confirmed: normalizeIds(row.confirmed),
    pendingSend: normalizeIds(row.pendingSend),
    pendingReceive: normalizeIds(row.pendingReceive),
    pendingApply: normalizeIds(row.pendingApply),
    at: typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : 0,
  };
}

function parseIndex(raw: string): PersistedGapIndex {
  const parsed: unknown = JSON.parse(raw);
  if (!isObject(parsed)) throw Error('gap-index schema mismatch');
  const root = parsed as { schemaVersion?: unknown; libraries?: unknown };
  if (root.schemaVersion !== SCHEMA_VERSION || !Array.isArray(root.libraries)) throw Error('gap-index schema mismatch');
  const libraries: StoredLibrary[] = [];
  for (const value of root.libraries) {
    if (!isObject(value)) throw Error('gap-index library mismatch');
    const lib = value as { sharedId?: unknown; devices?: unknown };
    if (typeof lib.sharedId !== 'string' || !lib.sharedId || !Array.isArray(lib.devices)) throw Error('gap-index library mismatch');
    const devices: DeviceGapReceipt[] = [];
    for (const entry of lib.devices) {
      const receipt = normalizeReceipt(entry);
      if (!receipt) throw Error('gap-index receipt mismatch');
      devices.push(receipt);
    }
    libraries.push({ sharedId: lib.sharedId, devices });
  }
  return { schemaVersion: SCHEMA_VERSION, libraries };
}

export class GapProtocolStore {
  private readonly file: string;
  private readonly localDeviceId?: string;
  constructor(stateDir: string, localDeviceId?: string) {
    this.file = join(stateDir, FILE_NAME);
    this.localDeviceId = localDeviceId;
  }
  private load(): PersistedGapIndex {
    if (!existsSync(this.file)) return { schemaVersion: SCHEMA_VERSION, libraries: [] };
    try {
      return parseIndex(readFileSync(this.file, 'utf8'));
    } catch {
      return { schemaVersion: SCHEMA_VERSION, libraries: [] };
    }
  }
  private save(index: PersistedGapIndex): void {
    const temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(index), 'utf8');
      renameSync(temp, this.file);
    } catch (error) {
      try { unlinkSync(temp); } catch { /* 临时文件已被清理 */ }
      throw error;
    }
  }
  private library(index: PersistedGapIndex, sharedId: string): DeviceGapReceipt[] {
    return index.libraries.find(lib => lib.sharedId === sharedId)?.devices ?? [];
  }
  recordReceipt(sharedId: string, receipt: DeviceGapReceipt): DeviceGapReceipt {
    if (typeof sharedId !== 'string' || !sharedId) throw Error('sharedId 不能为空');
    const next = normalizeReceipt(receipt);
    if (!next) throw Error('DeviceGapReceipt 无效');
    const index = this.load();
    const devices = [...this.library(index, sharedId)];
    const at = devices.findIndex(row => row.deviceId === next.deviceId);
    const old = at >= 0 ? devices[at] : undefined;
    const merged = rustSync.mergeGapReceipt<DeviceGapReceipt>(old ?? null, next);
    if (at >= 0) devices[at] = merged;
    else devices.push(merged);
    index.libraries = [...index.libraries.filter(lib => lib.sharedId !== sharedId), { sharedId, devices }];
    this.save(index);
    return { ...merged, confirmed: [...merged.confirmed], pendingSend: [...merged.pendingSend], pendingReceive: [...merged.pendingReceive], pendingApply: [...merged.pendingApply] };
  }
  private localEvidence(devices: DeviceGapReceipt[], override?: LocalGapEvidence): LocalGapEvidence {
    if (override) return { indexId: override.indexId, confirmed: normalizeIds(override.confirmed) };
    const own = this.localDeviceId ? devices.find(row => row.deviceId === this.localDeviceId) : undefined;
    if (own) return { indexId: own.indexId, confirmed: [...own.confirmed].sort() };
    if (!devices.length) return { indexId: '', confirmed: [] };
    const groups = new Map<string, DeviceGapReceipt[]>();
    for (const row of devices) groups.set(row.indexId, [...(groups.get(row.indexId) ?? []), row]);
    let dominant: DeviceGapReceipt[] = devices;
    for (const list of groups.values()) {
      if (list.length > dominant.length || (list.length === dominant.length && Math.max(...list.map(r => r.at)) > Math.max(...dominant.map(r => r.at)))) dominant = list;
    }
    return { indexId: dominant[0].indexId, confirmed: normalizeIds(dominant.flatMap(r => r.confirmed)) };
  }
  summary(sharedId: string, local?: LocalGapEvidence): GapSummary {
    if (typeof sharedId !== 'string' || !sharedId) throw Error('sharedId 不能为空');
    const devices = this.library(this.load(), sharedId);
    const evidence = this.localEvidence(devices, local);
    return rustSync.summarizeGap<GapSummary>(sharedId, evidence.indexId, evidence.confirmed, devices);
  }
}

export function recordContentGapReceipt(
  store: GapProtocolStore,
  sharedId: string,
  localDeviceId: string,
  deviceId: string,
  content: {
    peerIndexId?: unknown;
    peerIds?: unknown;
    receivedIds?: unknown;
    appliedIds?: unknown;
    localIds?: unknown;
  },
): GapSummary | undefined {
  const indexId = typeof content.peerIndexId === 'string' ? content.peerIndexId : '';
  if (!indexId) return undefined;
  const received = normalizeIds(content.receivedIds);
  const applied = normalizeIds(content.appliedIds);
  const appliedSet = new Set(applied);
  const peerConfirmed = normalizeIds(content.peerIds);
  const peerSet = new Set(peerConfirmed);
  const localIds = Array.isArray(content.localIds) ? normalizeIds(content.localIds) : undefined;
  const localConfirmed = localIds ? normalizeIds([...localIds, ...applied]) : applied;
  const at = Date.now();
  store.recordReceipt(sharedId, {
    deviceId, indexId, confirmed: peerConfirmed, pendingSend: [], pendingReceive: [],
    pendingApply: received.filter(id => !appliedSet.has(id)), at,
  });
  store.recordReceipt(sharedId, {
    deviceId: localDeviceId, indexId, confirmed: localConfirmed,
    pendingSend: localIds ? localConfirmed.filter(id => !peerSet.has(id)) : [],
    pendingReceive: [], pendingApply: [], at,
  });
  return store.summary(sharedId);
}
export type ContentGapFields = {
  peerIndexId?: unknown;
  peerIds?: unknown;
  receivedIds?: unknown;
  appliedIds?: unknown;
  localIds?: unknown;
};

/** 读取本机有效内容索引对象（含本机新改动），供差距回执把本机证据并入 confirmed/pendingSend。 */
export async function readLocalContentIds(
  call: (op: string, args?: unknown) => Promise<unknown>,
): Promise<string[] | undefined> {
  try {
    const ids: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 1000; page++) {
      const reply = (await call('syncContentList', { after })) as { ids?: unknown; nextAfter?: unknown } | null;
      if (!reply || typeof reply !== 'object' || !Array.isArray(reply.ids)) return undefined;
      for (const id of reply.ids) if (typeof id === 'string' && id) ids.push(id);
      if (reply.nextAfter === null) return ids;
      if (typeof reply.nextAfter !== 'string' || reply.nextAfter === after) return undefined;
      after = reply.nextAfter;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
