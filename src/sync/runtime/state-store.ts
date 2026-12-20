/** 同步运行时共享状态：配置快照、设备标识、状态汇总、失败计数与日志缓存。 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { WebContents } from 'electron';
import type { BuildIdentity } from '../../core/build-identity';
import type { RestoreChannel, RestoreChecks, SettingsConflict, SyncPendingItem } from '../../core/model';
import type { LanDiscovery, SyncFailureKind, SyncPeer } from '../auth-transport';
import { type createSyncHttpServer, createSyncRequestVerifier } from '../auth-transport';
import type { createConflictFiles } from '../conflicts';
import type { ChangePush } from '../op-reducers';
import { createDeviceBook } from './device-pairing';
import { createShareBook, type SharingHost } from './share-book';

export const syncDefault = { enabled: true, startEnabled: true, port: 38641, peers: [] as SyncPeer[] };

export type SyncConfigState = {
  enabled: boolean;
  startEnabled: boolean;
  port: number;
  peers: SyncPeer[];
};

export type SyncDependencies = {
  restore?: RestoreChannel;
  sharing?: SharingHost;
  contentSync?: boolean;
  requirePriorityScale?: boolean;
  pauseOnOpen?: boolean;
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
  lastCheck: number;
  okPeers: number;
  failedPeers: number;
  activePeer: string;
  peers: SyncPeerResult[];
  logs: SyncLogEntry[];
  conflicts: number;
  contentConflicts: number;
  structureConflicts?: number;
  settingsConflicts: number;
  pendingItems: SyncPendingItem[];
  pendingCountsKnown?: boolean;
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

export type SyncServer = ReturnType<typeof createSyncHttpServer>;
export type SyncVerifier = ReturnType<typeof createSyncRequestVerifier>;
export type ConflictFiles = ReturnType<typeof createConflictFiles>;

export type RuntimeState = {
  activity?: { sharedId: string; entry: SyncLogEntry }[];
  shares: ReturnType<typeof createShareBook>;
  sharedId?: string;
  retryShares?: () => Promise<void>;
  devices: ReturnType<typeof createDeviceBook>;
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
};

export function librarySyncAllowed(state: RuntimeState): boolean {
  const { isLibrarySyncEnabled } = state.deps;
  return isLibrarySyncEnabled ? isLibrarySyncEnabled() : true;
}

export function readLastOk(stateDir: string): number {
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, 'sync-last-ok.json'), 'utf8')) as { at?: number };
    return Number(raw?.at) || 0;
  } catch {
    return 0;
  }
}

export function writeLastOk(stateDir: string, at: number, writeLog: SyncDependencies['writeLog']): void {
  try {
    writeFileSync(join(stateDir, 'sync-last-ok.json'), JSON.stringify({ at }), 'utf8');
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

export function runtimeIdentity(deps: SyncDependencies, changed?: () => void) {
  const deviceId = readDeviceId(deps.stateDir, deps.writeLog);
  return {
    deviceId,
    activity: new Array<{ sharedId: string; entry: SyncLogEntry }>(),
    shares: createShareBook(deps.stateDir, deviceId, changed),
    devices: createDeviceBook(deps.stateDir, deviceId, changed),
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
      lastOk: readLastOk(deps.stateDir),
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
    if (state.activity.length > 30) state.activity.length = 30;
  }
  state.status.logs.unshift(entry);
  if (state.status.logs.length > 30) state.status.logs.length = 30;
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
    state.status.settingsConflicts = (await call<SettingsConflict[]>('syncSettingsConflicts')).length;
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
  } catch (error) {
    writeLog('sync:pending-counts', error);
  }
}
