/** 设置读写、同步配置及内容/结构/设置冲突裁决请求校验。 */
import type { SyncConflictChoice, SyncConflictResolution, SyncStructureResolutionInput } from '../../core/model';
import { isSyncSettingKey, type SettingsSnapshot } from '../../settings/sync';
import type { ContentJournal } from '../../sync/content-sync';
import { isVersionId } from '../../sync/content-sync';
import type { SyncConflict, SyncOp } from '../../sync/op-reducers';
import { isConflictFile } from '../../sync/conflicts';
import { id, invalid, nonNegInt, optId, record } from './primitives';

export interface SettingRead {
  key: string;
}

export interface SettingWrite {
  key: string;
  value: unknown;
}

export interface SyncSettingsSave {
  config: { enabled: boolean; startEnabled: boolean; port: number; peers: { name: string; address: string }[] };
  secret: { pass: string };
  name: string;
}

const KEY_PATTERN = /^[A-Za-z0-9:._-]{1,160}$/u;

export function readSettingRead(input: unknown): SettingRead {
  const key = record(input).key;
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) invalid();
  return { key };
}

export function readSettingWrite(input: unknown): SettingWrite {
  const value = record(input),
    key = value.key;
  if (typeof key !== 'string' || !KEY_PATTERN.test(key) || value.value === undefined) invalid();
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
    return { address, name: (peer.name as string | undefined) ?? address };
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

export interface SyncConflictActions {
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

const SCHEDULE_KINDS = new Set(['fsrs', 'reading', 'schedule']);

function readConflictOp(value: unknown): SyncOp {
  const op = record(value);
  id(op.id);
  id(op.nodeId);
  if (
    typeof op.kind !== 'string' ||
    !SCHEDULE_KINDS.has(op.kind) ||
    typeof op.afterState !== 'string' ||
    typeof op.reviewedAt !== 'number' ||
    !Number.isFinite(op.reviewedAt)
  )
    invalid();
  return op as unknown as SyncOp;
}

export function readSyncChooseContent(input: unknown): SyncChooseContentInput {
  const value = record(input),
    nodeId = id(value.nodeId);
  if (
    !Array.isArray(value.heads) ||
    value.heads.length < 2 ||
    value.heads.length > 64 ||
    !value.heads.every(isVersionId)
  )
    invalid();
  const heads = [...new Set(value.heads)];
  if (heads.length < 2 || !isVersionId(value.selected) || !heads.includes(value.selected)) invalid();
  return { nodeId, heads, selected: value.selected };
}

export function readSyncResolveStructure(input: unknown): SyncStructureResolutionInput {
  const value = record(input),
    nodeId = id(value.nodeId),
    { headId, choice } = value;
  if (
    !isVersionId(headId) ||
    (choice !== 'local' && choice !== 'incoming' && choice !== 'keep-deleted' && choice !== 'recreate') ||
    !Array.isArray(value.childIds)
  )
    invalid();
  const childIds = value.childIds.map(id);
  if (new Set(childIds).size !== childIds.length || childIds.includes(nodeId)) invalid();
  return { nodeId, headId, choice, childIds };
}

export function readSyncDiscardContent(input: unknown): SyncDiscardContentInput {
  return { nodeId: id(record(input).nodeId) };
}

export function readSyncResolveConflict(input: unknown): SyncResolveConflictInput {
  const value = record(input),
    { file, choice } = value;
  if (!isConflictFile(file) || (choice !== 'local' && choice !== 'incoming')) invalid();
  const conflict = record(value.conflict);
  id(conflict.nodeId);
  readConflictOp(conflict.local);
  readConflictOp(conflict.incoming);
  return { file, conflict: conflict as unknown as SyncConflict, choice };
}

export function readSyncSettingsResolve(input: unknown): SyncSettingsResolveInput {
  const value = record(input),
    { key, choice } = value;
  if (typeof key !== 'string' || !isSyncSettingKey(key) || (choice !== 'local' && choice !== 'remote')) invalid();
  const deviceId = optId(value.deviceId);
  return deviceId === undefined ? { key, choice } : { key, choice, deviceId };
}

export function readSyncRememberConflict(input: unknown): SyncRememberConflictInput {
  const value = record(input),
    detail = record(value.detail);
  id(detail.nodeId);
  id(detail.opId);
  if (typeof detail.opAt !== 'number' || !Number.isFinite(detail.opAt)) invalid();
  readConflictOp(detail.incoming);
  if (detail.local !== null && detail.local !== undefined) readConflictOp(detail.local);
  const peer = value.peer === undefined ? '' : value.peer;
  if (typeof peer !== 'string' || peer.length > 200 || (value.file !== undefined && !isConflictFile(value.file)))
    invalid();
  return value.file === undefined
    ? { detail: detail as unknown as SyncConflict, peer }
    : { detail: detail as unknown as SyncConflict, peer, file: value.file };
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
