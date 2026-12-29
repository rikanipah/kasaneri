/** 设置读写、同步配置及内容/结构/设置冲突裁决请求校验。 */
import type {
  ClearRatingChoice,
  ClearRatingGroup,
  SyncConflictChoice,
  SyncConflictResolution,
  SyncStructureResolutionInput,
} from '../../core/model';
import type { SettingsSnapshot } from '../../settings/sync';
import type { ContentJournal } from '../../sync/content-sync';
import { isVersionId } from '../../sync/content-sync';
import type { SyncConflict, SyncOp } from '../../sync/op-reducers';
import { isConflictFile } from '../../sync/conflicts';
import { id, invalid, nonNegInt, optId, record } from './primitives';

import {
  isWorkerSettingRead,
  isWorkerSettingWrite,
  type WorkerReadKey,
  type WorkerWriteKey,
} from '../../core/setting-access';

export interface SettingRead {
  key: WorkerReadKey;
}

export interface SettingWrite {
  key: WorkerWriteKey;
  value: unknown;
}

export interface SyncSettingsSave {
  config: { enabled: boolean; startEnabled: boolean; port: number; peers: { name: string; address: string }[] };
  secret: { pass: string };
  name: string;
}

export function readSettingRead(input: unknown): SettingRead {
  const key = record(input).key;
  if (!isWorkerSettingRead(key)) invalid();
  return { key };
}

export function readSettingWrite(input: unknown): SettingWrite {
  const value = record(input),
    key = value.key;
  if (!isWorkerSettingWrite(key) || value.value === undefined) invalid();
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value.value);
  } catch {
    invalid();
  }
  if (serialized === undefined || serialized.length > 65536) invalid();
  return { key, value: value.value };
}

export function readSyncSettingsSave(input: unknown): SyncSettingsSave {
  const value = record(input),
    config = record(value.config),
    secret = record(value.secret);
  const { enabled, startEnabled, port, peers } = config;
  if (typeof enabled !== 'boolean' || typeof startEnabled !== 'boolean') invalid();
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1024 || port > 65535) invalid();
  if (!Array.isArray(peers) || peers.length > 50) invalid();
  const normalized = peers.map(item => {
    const peer = record(item),
      address = id(peer.address);
    if (peer.name !== undefined && typeof peer.name !== 'string') invalid();
    if (peer.paused !== undefined && typeof peer.paused !== 'boolean') invalid();
    return { address, name: (peer.name as string | undefined) ?? address, ...(peer.paused ? { paused: true } : {}) };
  });
  if (typeof secret.pass !== 'string') invalid();
  const name = id(value.name);
  if (name.length > 80) invalid();
  return { config: { enabled, startEnabled, port, peers: normalized }, secret: { pass: secret.pass }, name };
}

export interface SyncChooseContentInput {
  nodeId: string;
  heads: string[];
  selected: string;
}

export interface SyncDiscardContentInput {
  nodeId: string;
  heads?: string[];
}

export interface SyncResolveConflictInput {
  file: string;
  conflict: SyncConflict;
  choice: SyncConflictChoice;
}

export interface SyncSettingsResolveInput {
  key: string;
  choice: 'local' | 'remote';
  deviceId?: string;
}

export interface SyncRememberConflictInput {
  detail: SyncConflict;
  peer: string;
  file?: string;
  peerDeviceId?: string;
}

export interface SyncArchiveConflictInput {
  file: string;
  reason: string;
}

export interface SyncContentCursorInput {
  deviceId: string;
  indexId: string;
  seq: number;
}

export function readClearRatingChoice(value: unknown): ClearRatingChoice {
  const input = record(value);
  const { choice, token } = input;
  if (Object.keys(input).length !== 3 || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) invalid();
  if (choice !== 'keep' && choice !== 'discard') invalid();
  return { cardId: id(input.cardId), choice, token };
}

export interface SyncConflictActions {
  syncClearRatings: { input: undefined; output: ClearRatingGroup[] };
  syncChooseRatings: { input: ClearRatingChoice; output: boolean };
  syncChooseContent: { input: SyncChooseContentInput; output: ReturnType<ContentJournal['apply']> };
  syncDiscardContent: { input: SyncDiscardContentInput; output: ReturnType<ContentJournal['discard']> };
  syncResolveStructure: { input: SyncStructureResolutionInput; output: ReturnType<ContentJournal['resolveStructure']> };
  syncResolveConflict: { input: SyncResolveConflictInput; output: SyncConflictResolution };
  syncSettingsResolve: { input: SyncSettingsResolveInput; output: SettingsSnapshot };
  syncRememberConflict: { input: SyncRememberConflictInput; output: true };
  syncArchiveConflict: { input: SyncArchiveConflictInput; output: true };
  syncContentPeerSeqSave: { input: SyncContentCursorInput; output: true };
  syncContentAcknowledge: { input: SyncContentCursorInput; output: boolean };
}

function readConflictOp(value: unknown): SyncOp {
  const op = record(value);
  const opId = id(op.id);
  const nodeId = id(op.nodeId);
  const kind = op.kind;
  if (
    (kind !== 'fsrs' && kind !== 'reading' && kind !== 'schedule') ||
    typeof op.afterState !== 'string' ||
    typeof op.reviewedAt !== 'number' ||
    !Number.isFinite(op.reviewedAt)
  )
    invalid();
  return {
    id: opId,
    kind,
    nodeId,
    reviewedAt: op.reviewedAt,
    rating: typeof op.rating === 'number' ? op.rating : null,
    action: typeof op.action === 'string' ? op.action : null,
    algorithmVersion: typeof op.algorithmVersion === 'string' ? op.algorithmVersion : null,
    beforeState: typeof op.beforeState === 'string' ? op.beforeState : '',
    afterState: op.afterState,
    details: typeof op.details === 'string' ? op.details : '',
    undoneAt: typeof op.undoneAt === 'number' ? op.undoneAt : null,
  };
}

function readConflict(value: unknown, requireOpMeta = false, requireLocal = false): SyncConflict {
  const conflict = record(value);
  const nodeId = id(conflict.nodeId);
  if (requireOpMeta) {
    id(conflict.opId);
    if (typeof conflict.opAt !== 'number' || !Number.isFinite(conflict.opAt)) invalid();
  }
  const incoming = readConflictOp(conflict.incoming);
  const local =
    !requireLocal && (conflict.local === null || conflict.local === undefined) ? null : readConflictOp(conflict.local);
  const opId = typeof conflict.opId === 'string' ? id(conflict.opId) : incoming.id;
  const opAt =
    typeof conflict.opAt === 'number' && Number.isFinite(conflict.opAt) ? conflict.opAt : incoming.reviewedAt;
  const localAt = typeof conflict.localAt === 'number' && Number.isFinite(conflict.localAt) ? conflict.localAt : 0;
  const reason = conflict.reason === 'diverged' ? 'diverged' : 'older';
  return { nodeId, opId, opAt, localAt, reason, incoming, local, localState: conflict.localState };
}

function readConflictHeads(input: unknown): string[] {
  if (!Array.isArray(input) || input.length < 2 || input.length > 64 || !input.every(isVersionId)) invalid();
  if (new Set(input).size !== input.length) invalid();
  return input;
}

export function readSyncChooseContent(input: unknown): SyncChooseContentInput {
  const value = record(input),
    nodeId = id(value.nodeId),
    heads = readConflictHeads(value.heads);
  if (!isVersionId(value.selected) || !heads.includes(value.selected)) invalid();
  return { nodeId, heads, selected: value.selected };
}

export function readSyncResolveStructure(input: unknown): SyncStructureResolutionInput {
  const value = record(input),
    nodeId = id(value.nodeId),
    { headId, choice } = value;
  if (
    !isVersionId(headId) ||
    (choice !== 'local' &&
      choice !== 'incoming' &&
      choice !== 'keep-deleted' &&
      choice !== 'recreate' &&
      choice !== 'delete-subtree') ||
    !Array.isArray(value.childIds)
  )
    invalid();
  const childIds = value.childIds.map(id);
  if (new Set(childIds).size !== childIds.length || childIds.includes(nodeId)) invalid();
  return { nodeId, headId, choice, childIds };
}

export function readSyncDiscardContent(input: unknown): SyncDiscardContentInput {
  const { nodeId, heads } = record(input);
  if (heads === undefined) return { nodeId: id(nodeId) };
  return { nodeId: id(nodeId), heads: readConflictHeads(heads) };
}

export function readSyncResolveConflict(input: unknown): SyncResolveConflictInput {
  const value = record(input),
    { file, choice } = value;
  if (!isConflictFile(file) || (choice !== 'local' && choice !== 'incoming')) invalid();
  return { file, conflict: readConflict(value.conflict, false, true), choice };
}

export function readSyncSettingsResolve(input: unknown): SyncSettingsResolveInput {
  const value = record(input),
    { key, choice } = value;
  if (
    typeof key !== 'string' ||
    !/^(?:(?:settingChoice|deckChoice|wholeChoice):[a-f0-9]{64}|globalSettings)$/.test(key) ||
    (choice !== 'local' && choice !== 'remote')
  )
    invalid();
  const deviceId = optId(value.deviceId);
  return deviceId === undefined ? { key, choice } : { key, choice, deviceId };
}

export function readSyncRememberConflict(input: unknown): SyncRememberConflictInput {
  const value = record(input);
  const detail = readConflict(value.detail, true);
  const peer = value.peer === undefined ? '' : value.peer;
  if (typeof peer !== 'string' || peer.length > 200 || (value.file !== undefined && !isConflictFile(value.file)))
    invalid();
  const rawDevice = value.peerDeviceId;
  if (rawDevice !== undefined && typeof rawDevice !== 'string') invalid();
  const peerDeviceId = typeof rawDevice === 'string' ? rawDevice.trim().toLowerCase() : '';
  if (peerDeviceId && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(peerDeviceId)) invalid();
  return {
    detail,
    peer,
    ...(value.file === undefined ? {} : { file: value.file }),
    ...(peerDeviceId ? { peerDeviceId } : {}),
  };
}

export function readSyncArchiveConflict(input: unknown): SyncArchiveConflictInput {
  const value = record(input);
  if (!isConflictFile(value.file)) invalid();
  const reason = value.reason === undefined ? '' : value.reason;
  if (typeof reason !== 'string' || reason.length > 500) invalid();
  return { file: value.file, reason };
}

export function readSyncContentCursor(input: unknown): SyncContentCursorInput {
  const value = record(input),
    deviceId = id(value.deviceId),
    indexId = id(value.indexId);
  if (deviceId.length > 200 || indexId.length > 200) invalid();
  return { deviceId, indexId, seq: nonNegInt(value.seq) };
}
