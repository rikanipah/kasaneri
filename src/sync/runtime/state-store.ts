/** 同步运行时共享状态：配置快照、设备标识、状态汇总、失败计数与日志缓存。 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import type { BuildIdentity } from '../../core/build-identity';
import type {
  DeviceProbe,
  PairNotice,
  PairRequest,
  RestoreChannel,
  RestoreChecks,
  SettingsConflict,
  SyncPendingItem,
} from '../../core/model';
import type { LanDiscovery, SyncFailureKind, SyncPeer } from '../auth-transport';
import { type createSyncHttpServer, createSyncRequestVerifier } from '../auth-transport';
import type { createConflictFiles } from '../conflicts';
import type { ChangePush } from '../op-reducers';
import { countSettingsConflicts } from '../../core/sync-conflict-counts';
import { createDeviceBook } from './device-pairing';
import { GapProtocolStore, type GapSummary } from './gap-protocol';
import { createShareBook, type SharingHost } from './share-book';

export const syncDefault = { enabled: true, startEnabled: true, port: 38641, peers: [] as SyncPeer[] };

export type SyncConfigState = {
  enabled: boolean;
  startEnabled: boolean;
  port: number;
  peers: SyncPeer[];
};

export type DeviceProfile = { name: string; port: number; passphrase: string };
export type DeviceProfileStore = { read(): DeviceProfile | undefined; write(profile: DeviceProfile): void };

export type SyncDependencies = {
  deviceProfile?: DeviceProfileStore;
  restore?: RestoreChannel;
  sharing?: SharingHost;
  contentSync?: boolean;
  requirePriorityScale?: boolean;
  pauseOnOpen?: boolean;
  globalPauseOnOpen?: boolean;
  isGlobalPaused?: () => boolean;
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  waitForDatabase: () => Promise<void>;
  isDatabaseRunning: () => boolean;
  libraryId?: () => string;
  libraryRoot?: () => string | undefined;
  isSyncWindow?: (sender: WebContents) => boolean;
  isLibrarySyncEnabled?: () => boolean;
  isMainWindow: (sender: WebContents) => boolean;

  isOurWindow?: (sender: WebContents) => boolean;
  isEditingElsewhere: (sender: WebContents, nodeId: string) => boolean;
  dataDir: string;
  stateDir: string;
  getVersion: () => string;
  getBuild?: () => BuildIdentity | null;
  writeLog: (scope: string, detail: unknown) => void;
};

export type SyncPeerResult = {
  name: string;
  address: string;
  ok: boolean;
  at: number;
  message: string;
  received?: number;
  awaiting?: number;
  pulled?: number;
};

export type SyncLogEntry = {
  at: number;
  peer: string;
  ok: boolean;
  pulled: number;
  pushed: number;
  ms: number;
  message: string;
  changed?: boolean;
  kind?: SyncFailureKind;
};

export type SyncCycleSummary = { pulled: number; pushed: number; ms: number; failed: number };

export type SyncStatus = {
  at: number;
  pulled: number;
  pushed: number;
  error: string;
  running: boolean;
  connected: boolean;
  lastOk: number;
  lastOkPeer?: string;
  syncStep?: number;
  transfers?: number;
  incomingChecks?: number;
  pendingBytes?: number;
  pendingCount?: number;
  lastCheck: number;
  okPeers: number;
  failedPeers: number;
  activePeer: string;
  peers: SyncPeerResult[];
  logs: SyncLogEntry[];
  conflicts: number;
  contentConflicts: number;
  structureConflicts?: number;
  /** 结构等待条目数，仅用于从待写回卡片数中扣除；冲突数只看 structureConflicts 的分区数。 */
  structurePendingEntries?: number;
  settingsConflicts: number;
  pendingItems: SyncPendingItem[];
  receivedIds?: string[];
  pendingCountsKnown?: boolean;
  pendingApplyKnown?: boolean;
  pendingApply?: number;
  dirtyContent: number;
  stagedOps: number;
  clearPending?: number;
  clearDisputes?: number;
  clearRatings?: number;
  contentPending: number;
  version: string;
  build?: BuildIdentity | null;
  peerBuilds: Record<string, BuildIdentity>;
  restoreChecks?: RestoreChecks;
  peerVersions: Record<string, string>;
  lastCycle?: SyncCycleSummary;
  gapSummary?: GapSummary;
};

export type SyncFailureEvent = {
  at: number;
  kind: SyncFailureKind;
  peer: string;
  address: string;
  message: string;
};

export type SyncFailureState = {
  total: number;
  counts: Partial<Record<SyncFailureKind, number>>;
  recent: SyncFailureEvent[];
};

export type PeerBackoff = { failures: number; until: number };
export type ContentWait = { signature: string; reported: boolean };
export type OutgoingPairState = {
  requestId: string;
  deviceId: string;
  name: string;
  addresses: string[];
  lastAddress: string;
  verifiedAt: number;
  sentAt: number;
  expiresAt: number;
  secret: string;
  probes: DeviceProbe[];
};

export type SyncServer = ReturnType<typeof createSyncHttpServer>;
export type SyncVerifier = ReturnType<typeof createSyncRequestVerifier>;
export type ConflictFiles = ReturnType<typeof createConflictFiles>;

export type RuntimeState = {
  activity?: { sharedId: string; entry: SyncLogEntry }[];
  shares: ReturnType<typeof createShareBook>;
  sharedId?: string;
  retryShares?: () => Promise<void>;
  devices: ReturnType<typeof createDeviceBook>;
  gapStore: GapProtocolStore;
  pairRequests: Map<string, PairRequest>;
  outgoingPairRequests: Map<string, OutgoingPairState>;
  pairNotices: PairNotice[];
  discoveryRequested?: boolean;
  deps: SyncDependencies;
  status: SyncStatus;
  config: SyncConfigState;
  passphrase: string;
  deviceName: string;
  deviceId: string;
  verify: SyncVerifier;
  server: SyncServer | null;
  bindServer?: () => Promise<void>;
  requestRound?: () => void;
  discovery?: LanDiscovery;
  deviceIdByName: Map<string, string>;
  announcedDevices: Set<string>;
  nudgeAddresses: Set<string>;
  reportedPeerVersions: Map<string, string>;
  contentWaitByDevice: Map<string, ContentWait>;
  lastOkAddresses: string[];
  lastLogSignature: string;
  lastFailureSignature: string;
  lastHeartbeatDay: string;
  peerBackoff: Map<string, PeerBackoff>;
  deviceFailures: Map<string, string>;
  automaticSync?: ReturnType<typeof setTimeout>;
  nextSync?: ReturnType<typeof setTimeout>;
  pendingNudge: boolean;
  activeSyncCycle?: Promise<void>;
  cycleController?: AbortController;
  changePush?: ChangePush;
  failureEvents: SyncFailureEvent[];
  failureCounts: Partial<Record<SyncFailureKind, number>>;
  failureTotal: number;
  conflicts?: ConflictFiles;
  nudgeDeviceProbe?: (deviceId?: string, remoteIp?: string) => void;
  onGlobalPauseChanged?: (paused: boolean) => void;
  resendPendingShares?: (deviceId?: string) => void;
};

export function librarySyncAllowed(state: RuntimeState): boolean {
  const { isLibrarySyncEnabled } = state.deps;
  return isLibrarySyncEnabled ? isLibrarySyncEnabled() : true;
}

function readLastSuccess(stateDir: string) {
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, 'sync-last-ok.json'), 'utf8')) as { at?: number; peer?: string };
    return { lastOk: Number(raw?.at) || 0, lastOkPeer: typeof raw.peer === 'string' ? raw.peer : undefined };
  } catch {
    return { lastOk: 0 };
  }
}

export function writeLastOk(stateDir: string, at: number, writeLog: SyncDependencies['writeLog'], peer?: string): void {
  try {
    writeFileSync(join(stateDir, 'sync-last-ok.json'), JSON.stringify({ at, peer }), 'utf8');
  } catch (error) {
    writeLog('sync:last-ok-write', error);
  }
}

export function readDeviceId(stateDir: string, writeLog: SyncDependencies['writeLog']): string {
  const file = join(stateDir, 'sync-device-id');
  try {
    if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  } catch {
    // 设备标识文件不可读时重新生成
  }
  const id = randomUUID();
  try {
    writeFileSync(file, id, 'utf8');
  } catch (error) {
    writeLog('sync:device-id-write', error);
  }
  return id;
}

const SYNC_ACTIVITY_LIMIT = 100;

function readSyncActivity(
  stateDir: string,
  writeLog: (label: string, error: unknown) => void,
): { sharedId: string; entry: SyncLogEntry }[] {
  const file = join(stateDir, 'sync-activity.json');
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is { sharedId: string; entry: SyncLogEntry } =>
          Boolean(item) &&
          typeof item.sharedId === 'string' &&
          Boolean(item.entry) &&
          typeof item.entry.at === 'number' &&
          typeof item.entry.message === 'string',
      )
      .slice(0, SYNC_ACTIVITY_LIMIT);
  } catch (error) {
    writeLog('sync:activity-read', error);
    return [];
  }
}

function writeSyncActivity(
  stateDir: string,
  rows: { sharedId: string; entry: SyncLogEntry }[],
  writeLog: (label: string, error: unknown) => void,
): void {
  const file = join(stateDir, 'sync-activity.json');
  const tmp = file + '.' + process.pid + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(rows.slice(0, SYNC_ACTIVITY_LIMIT)), 'utf8');
    renameSync(tmp, file);
  } catch (error) {
    writeLog('sync:activity-write', error);
  }
}

export function runtimeIdentity(deps: SyncDependencies, changed?: () => void) {
  const deviceId = readDeviceId(deps.stateDir, deps.writeLog);
  return {
    deviceId,
    activity: readSyncActivity(deps.stateDir, deps.writeLog),
    shares: createShareBook(deps.stateDir, deviceId, changed),
    devices: createDeviceBook(deps.stateDir, deviceId, changed),
    gapStore: new GapProtocolStore(deps.stateDir, deviceId),
    verify: createSyncRequestVerifier(join(deps.stateDir, 'sync-requests.sqlite')),
  };
}

export function createRuntimeState(deps: SyncDependencies, identity: ReturnType<typeof runtimeIdentity>): RuntimeState {
  return {
    deps,
    status: {
      at: 0,
      pulled: 0,
      pushed: 0,
      error: '',
      running: false,
      connected: false,
      ...readLastSuccess(deps.stateDir),
      lastCheck: 0,
      okPeers: 0,
      failedPeers: 0,
      activePeer: '',
      peers: [],
      logs: [],
      conflicts: 0,
      contentConflicts: 0,
      settingsConflicts: 0,
      pendingItems: [],
      dirtyContent: 0,
      stagedOps: 0,
      contentPending: 0,
      version: deps.getVersion(),
      build: deps.getBuild?.(),
      peerBuilds: {},
      peerVersions: {},
    },
    config: { ...syncDefault },
    passphrase: '',
    deviceName: hostname(),
    ...identity,
    pairRequests: new Map(),
    outgoingPairRequests: new Map(),
    pairNotices: [],
    sharedId: deps.sharing?.registry().libraries.find(entry => entry.id === (deps.libraryId?.() ?? 'default'))
      ?.sharedId,
    server: null,
    deviceIdByName: new Map(),
    announcedDevices: new Set(),
    nudgeAddresses: new Set(),
    reportedPeerVersions: new Map(),
    contentWaitByDevice: new Map(),
    lastOkAddresses: [],
    lastLogSignature: '',
    lastFailureSignature: '',
    lastHeartbeatDay: '',
    peerBackoff: new Map(),
    deviceFailures: new Map(),
    pendingNudge: false,
    failureEvents: [],
    failureCounts: {},
    failureTotal: 0,
  };
}

export function pushSyncLog(state: RuntimeState, entry: SyncLogEntry): void {
  if (state.activity && state.sharedId) {
    state.activity.unshift({ sharedId: state.sharedId, entry });
    if (state.activity.length > SYNC_ACTIVITY_LIMIT) state.activity.length = SYNC_ACTIVITY_LIMIT;
    writeSyncActivity(state.deps.stateDir, state.activity, state.deps.writeLog);
  }
  state.status.logs.unshift(entry);
  if (state.status.logs.length > SYNC_ACTIVITY_LIMIT) state.status.logs.length = SYNC_ACTIVITY_LIMIT;
}

export function recordFailure(
  state: RuntimeState,
  kind: SyncFailureKind,
  peer: string,
  address: string,
  message: string,
): void {
  state.failureTotal += 1;
  state.failureCounts[kind] = (state.failureCounts[kind] ?? 0) + 1;
  state.failureEvents.unshift({ at: Date.now(), kind, peer, address, message });
  if (state.failureEvents.length > 20) state.failureEvents.length = 20;
}

export function failureState(state: RuntimeState): SyncFailureState {
  return { total: state.failureTotal, counts: { ...state.failureCounts }, recent: [...state.failureEvents] };
}

export async function refreshSettingsConflicts(state: RuntimeState): Promise<void> {
  const { call, isDatabaseRunning, writeLog } = state.deps;
  if (!isDatabaseRunning()) return;
  try {
    state.status.settingsConflicts = countSettingsConflicts(await call<SettingsConflict[]>('syncSettingsConflicts'));
  } catch (error) {
    writeLog('sync:settings-conflicts', error);
  }
}

export async function refreshPendingCounts(state: RuntimeState): Promise<void> {
  const { call, isDatabaseRunning, writeLog } = state.deps;
  state.status.pendingCountsKnown = false;
  if (!isDatabaseRunning()) return;
  try {
    const counts = await call<{
      clearPending?: number;
      clearDisputes?: number;
      clearRatings?: number;
      bytes?: number;
      dirty: number;
      staged: number;
      pending: number;
    }>('syncPendingCounts');
    state.status.pendingCountsKnown = [counts?.dirty, counts?.staged, counts?.pending].every(
      n => Number.isSafeInteger(n) && n >= 0,
    );
    state.status.dirtyContent = Number(counts?.dirty) || 0;
    state.status.clearPending = Number(counts?.clearPending) || 0;
    state.status.clearDisputes = Number(counts?.clearDisputes) || 0;
    state.status.clearRatings = Number(counts?.clearRatings) || 0;
    state.status.stagedOps = Number(counts?.staged) || 0;
    state.status.contentPending = Number(counts?.pending) || 0;
    state.status.pendingBytes = counts?.bytes;
    state.status.pendingCount = state.status.dirtyContent + state.status.contentPending + state.status.stagedOps;
  } catch (error) {
    writeLog('sync:pending-counts', error);
  }
}
