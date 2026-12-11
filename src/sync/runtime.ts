import { createConflictFiles } from './conflict-files';
import { type BuildIdentity } from '../core/build-identity';
/** 装配同步服务，管理设备回合、重试、状态和冲突入口。 */
import { t } from '../core/i18n';
import type { IpcMain, WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { localAddresses, normalizePeers, syncPeerPost, type SyncPeer } from './peers';
import { syncErrorMessage } from './error-message';
import { createSyncRequestVerifier } from './request-auth';
import { createSyncHttpServer } from './server';
import { createLanDiscovery, isVirtualInterface, LAN_ANNOUNCE_TTL_MS, type LanDiscovery } from './lan-discovery';
import { createChangePush, isLocalChangeAction } from './local-changes';
import { firstReachable } from './address-race';
import { failureKind, type SyncFailureKind } from './failure-kind';
import type { SettingsConflict } from '../settings/sync';
import { registerSyncIpc } from './runtime-ipc';
import { runSyncWithPeer } from './runtime-peer';

type SyncDependencies = {
  contentSync?: boolean;
  call: <T = any>(action: string, payload?: unknown) => Promise<T>;
  waitForDatabase: () => Promise<void>;
  isDatabaseRunning: () => boolean;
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

const syncDefault = { enabled: true, startEnabled: true, port: 38641, peers: [] as SyncPeer[] };

export function backoffDelay(failures: number, jitter = Math.random()): number {
  const base = [0, 15_000, 60_000, 3 * 60_000, 10 * 60_000][Math.min(Math.max(0, failures), 4)];
  return base * Math.max(0, 1 + (jitter * 0.2 - 0.1));
}

export function createSyncService({
  contentSync,
  call,
  waitForDatabase,
  isDatabaseRunning,
  isLibrarySyncEnabled,
  isMainWindow,
  isOurWindow,
  isEditingElsewhere,
  dataDir,
  stateDir,
  getVersion,
  getBuild,
  writeLog,
}: SyncDependencies) {
  const canHandleConflicts = (sender: WebContents) => isMainWindow(sender) || Boolean(isOurWindow?.(sender));
  const librarySyncAllowed = () => (isLibrarySyncEnabled ? isLibrarySyncEnabled() : true);
  let syncDeviceName = hostname();
  let syncConfig = { ...syncDefault };
  let syncPassphrase = '';
  let syncServer: ReturnType<typeof createSyncHttpServer> | null = null;

  const lastOkFile = join(stateDir, 'sync-last-ok.json');
  const loadLastOk = () => {
    try {
      const raw = JSON.parse(readFileSync(lastOkFile, 'utf8')) as { at?: number };
      return Number(raw?.at) || 0;
    } catch {
      return 0;
    }
  };
  const saveLastOk = (at: number) => {
    try {
      writeFileSync(lastOkFile, JSON.stringify({ at }), 'utf8');
    } catch (error) {
      writeLog('sync:last-ok-write', error);
    }
  };

  let syncStatus: any = {
    at: 0,
    pulled: 0,
    pushed: 0,
    error: '',
    running: false,
    connected: false,
    lastOk: loadLastOk(),
    lastCheck: 0,
    okPeers: 0,
    failedPeers: 0,
    activePeer: '',
    peers: [] as any[],
    logs: [] as any[],
    conflicts: 0,
    contentConflicts: 0,
    settingsConflicts: 0,
    pendingItems: [] as any[],
    dirtyContent: 0,
    stagedOps: 0,
    contentPending: 0,
    version: getVersion(),
    build: getBuild?.(),
    peerBuilds: {},
    peerVersions: {} as Record<string, string>,
  };
  let lastLogSignature = '';

  let lastFailureSignature = '';

  let lastHeartbeatDay = '';

  const reportedPeerVersions = new Map<string, string>();
  function pushSyncLog(entry: any) {
    syncStatus.logs.unshift(entry);
    if (syncStatus.logs.length > 30) syncStatus.logs.length = 30;
  }
  const syncDeviceId = (() => {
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
  })();

  let lanDiscovery: LanDiscovery | undefined;

  const deviceIdByName = new Map<string, string>();
  const announcedDevices = new Set<string>();
  const verify = createSyncRequestVerifier(join(stateDir, 'sync-requests.sqlite'));

  const nudgeAddresses = new Set<string>();

  let lastOkAddresses: string[] = [];

  async function startSyncServer() {
    if (syncServer) {
      const previous = syncServer;
      syncServer = null;
      if (previous.listening)
        await new Promise<void>((resolve, reject) => {
          previous.close(error => (error ? reject(error) : resolve()));
          previous.closeAllConnections();
        });
    }
    if (!syncConfig.enabled || !librarySyncAllowed()) return;
    const server = createSyncHttpServer({
      contentSync,
      passphrase: () => syncPassphrase,
      verify,
      waitForDatabase,
      call,
      getVersion,
      getBuild,
      deviceId: syncDeviceId,
      promoteLegacyDecisions,
      writeConflicts,
      peerSeen: handlePeerSeen,

      settingsChanged: () => {
        void refreshSettingsConflicts();
      },
      stateChanged: () => {
        void refreshPendingCounts();
      },
      onError: error => {
        syncStatus.error = error instanceof Error ? error.message : String(error);
      },
    });
    syncServer = server;
    await new Promise<void>(resolve => {
      const settled = () => {
        server.off('listening', settled);
        server.off('error', settled);
        resolve();
      };
      server.once('listening', settled);
      server.once('error', settled);
      server.listen({ port: syncConfig.port, host: syncPassphrase ? undefined : '127.0.0.1' });
    });
  }

  const {
    conflictsDir,
    writeConflicts,
    appendContentHistory,
    readContentHistory,
    archiveConflict,
    readScheduleConflict,
    promoteLegacyDecisions,
    listScheduleConflicts,
  } = createConflictFiles({
    dataDir,
    call,
    writeLog,
    onConflictCount: count => {
      syncStatus.conflicts = count;
    },
  });

  async function refreshSettingsConflicts() {
    if (!isDatabaseRunning()) return;
    try {
      syncStatus.settingsConflicts = (await call<SettingsConflict[]>('syncSettingsConflicts')).length;
    } catch (error) {
      writeLog('sync:settings-conflicts', error);
    }
  }

  async function refreshPendingCounts() {
    if (!isDatabaseRunning()) return;
    try {
      const counts = await call<{ dirty: number; staged: number; pending: number }>('syncPendingCounts');
      syncStatus.dirtyContent = Number(counts?.dirty) || 0;
      syncStatus.stagedOps = Number(counts?.staged) || 0;
      syncStatus.contentPending = Number(counts?.pending) || 0;
    } catch (error) {
      writeLog('sync:pending-counts', error);
    }
  }

  const contentWaitByDevice = new Map<string, { signature: string; reported: boolean }>();

  async function syncWithPeer(base: string, signal: AbortSignal, onConnect: () => void) {
    return runSyncWithPeer(
      {
        contentSync,
        syncDeviceId,
        syncDeviceName,
        syncPassphrase,
        port: syncConfig.port,
        syncStatus,
        nudgeAddresses,
        reportedPeerVersions,
        contentWaitByDevice,
        getVersion,
        call,
        writeLog,
        writeConflicts,
        promoteLegacyDecisions,
        recordFailure,
        saveLastOk,
        refreshPendingCounts,
        getLastLogSignature: () => lastLogSignature,
        setLastLogSignature: sig => {
          lastLogSignature = sig;
        },
        pushSyncLog,
      },
      base,
      signal,
      onConnect,
    );
  }
  let activeSyncCycle: Promise<void> | undefined;
  let cycleController: AbortController | undefined;

  let automaticSync: ReturnType<typeof setTimeout> | undefined;
  function scheduleAutomaticSync() {
    if (automaticSync) clearTimeout(automaticSync);
    automaticSync = setTimeout(
      () => {
        backgroundSync();
        scheduleAutomaticSync();
      },
      45_000 + Math.floor(Math.random() * 30_000),
    );
    automaticSync.unref?.();
  }
  let nextSync: ReturnType<typeof setTimeout> | undefined;
  let pendingNudge = false;
  function backgroundSync() {
    if (!isDatabaseRunning() || !syncPassphrase) return;
    void runSyncCycle()
      .then(async () => {
        if (!pendingNudge) return;
        pendingNudge = false;
        await nudgePeersToPull();
      })
      .catch(error => writeLog(t('同步'), error));
  }
  function scheduleSync(nudgeAfter = false) {
    if (nudgeAfter) pendingNudge = true;
    clearTimeout(nextSync);
    nextSync = setTimeout(backgroundSync, 1000).unref();
  }

  async function nudgePeersToPull() {
    const addresses = [...new Set(lastOkAddresses.filter(address => nudgeAddresses.has(address)))];
    for (const address of addresses) {
      try {
        await syncPeerPost(address, syncPassphrase)(
          '/sync/notify',
          { deviceId: syncDeviceId, name: syncDeviceName, port: syncConfig.port },
          AbortSignal.timeout(5000),
        );
      } catch {
        // 唤醒通知为尽力而为，对端不可达时由定时同步兜底
      }
    }
  }

  const changePush = createChangePush({
    push: async () => {
      if (!isDatabaseRunning() || !syncPassphrase) return;
      await runSyncCycle();

      scheduleAutomaticSync();
      await nudgePeersToPull();
    },
    onError: error => writeLog(t('同步'), error),
  });

  function notifyLocalChange(action?: string) {
    if (!syncConfig.enabled || !librarySyncAllowed() || !syncConfig.peers.length || !syncPassphrase) return;
    if (action && !isLocalChangeAction(action)) return;
    changePush.notify();
  }
  function runSyncCycle(): Promise<void> {
    if (activeSyncCycle) return activeSyncCycle;
    if (!syncConfig.enabled || !librarySyncAllowed() || !syncConfig.peers.length) return Promise.resolve();
    cycleController = new AbortController();
    activeSyncCycle = performSyncCycle([...syncConfig.peers], cycleController.signal).finally(() => {
      activeSyncCycle = undefined;
      cycleController = undefined;
    });
    return activeSyncCycle;
  }

  const transient = (error: unknown) => {
    const item = error as Error & { cause?: { code?: string }; name?: string };
    if (item?.name === 'TimeoutError') return true;
    const code = item?.cause?.code || '';
    if (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EPIPE' || code === 'UND_ERR_SOCKET') return true;
    return /fetch failed/i.test(String(item?.message || ''));
  };
  async function syncPeerWithRetry(
    address: string,
    signal: AbortSignal,
    onConnect: () => void,
  ): Promise<{ deviceId: string }> {
    try {
      return await syncWithPeer(address, signal, onConnect);
    } catch (error) {
      if (signal.aborted || !transient(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 1500));
      if (signal.aborted) throw error;
      return await syncWithPeer(address, signal, onConnect);
    }
  }

  const peerBackoff = new Map<string, { failures: number; until: number }>();

  const deviceFailures = new Map<string, string>();
  function clearDeviceBackoff(deviceName?: string, remoteIp?: string) {
    if (deviceName) {
      for (const peer of syncConfig.peers) {
        if (peer.name === deviceName) peerBackoff.delete(peer.address);
      }
      const learned = deviceIdByName.get(deviceName);
      if (learned) {
        for (const address of lanDiscovery?.addressesFor(learned) ?? []) peerBackoff.delete(address);
      }
    }
    if (remoteIp) {
      const prefix = remoteIp + ':';
      for (const key of [...peerBackoff.keys()]) {
        if (key.startsWith(prefix)) peerBackoff.delete(key);
      }
    }
  }
  function handlePeerSeen(info: { remoteIp: string; deviceId?: string; name?: string; port?: number; nudge: boolean }) {
    let matchedName: string | undefined;
    if (info.deviceId) {
      matchedName = [...deviceIdByName.entries()].find(([, id]) => id === info.deviceId)?.[0];
    }
    if (!matchedName && info.remoteIp) {
      matchedName = syncConfig.peers.find(peer => peer.address.split(':')[0] === info.remoteIp)?.name;
    }
    if (!matchedName) {
      const uniqueNames = [...new Set(syncConfig.peers.map(peer => peer.name))];
      if (uniqueNames.length === 1) {
        const onlyName = uniqueNames[0];
        const ipPrefix = info.remoteIp.split('.').slice(0, 3).join('.');
        const sameSubnet = Boolean(
          ipPrefix &&
            info.remoteIp.includes('.') &&
            syncConfig.peers.some(peer => {
              const host = peer.address.split(':')[0];
              return host.includes('.') && host.split('.').slice(0, 3).join('.') === ipPrefix;
            }),
        );
        if ((info.name && info.name === onlyName) || sameSubnet) matchedName = onlyName;
      }
    }
    if (matchedName && info.deviceId) deviceIdByName.set(matchedName, info.deviceId);
    clearDeviceBackoff(matchedName, info.remoteIp);
    if (info.nudge && !matchedName) peerBackoff.clear();
    if (info.nudge) {
      scheduleSync();
    } else if (
      !syncStatus.connected ||
      syncStatus.failedPeers > 0 ||
      (matchedName ? deviceFailures.has(matchedName) : deviceFailures.size > 0)
    ) {
      scheduleSync();
    }
  }
  async function performSyncCycle(peers: typeof syncConfig.peers, signal: AbortSignal) {
    let connected = false,
      succeeded = 0;
    const started = Date.now(),
      beforePull = syncStatus.pulled,
      beforePush = syncStatus.pushed;
    const failures: string[] = [];
    const okAddresses: string[] = [];

    const peerResults: any[] = [...(syncStatus.peers || [])];
    syncStatus.running = true;
    syncStatus.lastCheck = started;

    const devices = new Map<string, typeof peers>();
    for (const peer of peers) {
      const list = devices.get(peer.name) || [];
      list.push(peer);
      devices.set(peer.name, list);
    }
    const record = (address: string, name: string, ok: boolean, message: string) => {
      const hit = peerResults.find(item => item.address === address);
      const result = { name, address, ok, at: Date.now(), message };
      if (hit) Object.assign(hit, result);
      else peerResults.push(result);
    };
    try {
      for (const [name, addresses] of devices) {
        if (signal.aborted) break;

        const learned = deviceIdByName.get(name);
        const discovered = learned ? (lanDiscovery?.addressesFor(learned) ?? []) : [];
        const fresh = learned ? Date.now() - (lanDiscovery?.lastSeenAt(learned) ?? 0) <= LAN_ANNOUNCE_TTL_MS : false;
        const extra = discovered
          .filter(address => !addresses.some(peer => peer.address === address))
          .map(address => ({ name, address }));
        const candidates = fresh ? [...extra, ...addresses] : [...addresses, ...extra];

        const backedOff = (peer: { address: string }) => {
          const state = peerBackoff.get(peer.address);
          return Boolean(state && state.until > Date.now() && candidates.length > 1);
        };
        const activeCandidates = candidates.filter(peer => !backedOff(peer));
        const probeErrors = new Map<string, unknown>();
        const winner = await firstReachable(
          (address, probeSignal) => syncPeerPost(address, syncPassphrase)('/sync/health', {}, probeSignal),
          activeCandidates.map(peer => peer.address),
          {
            signal,
            onFailure: (address, error) => {
              probeErrors.set(address, error);
            },
          },
        );
        const ordered = winner
          ? [
              ...candidates.filter(peer => peer.address === winner),
              ...candidates.filter(peer => peer.address !== winner),
            ]
          : candidates;
        let deviceOk = false,
          lastError: unknown = undefined,
          skipped = 0,
          attempted = 0;
        const recordPeerError = (peer: { address: string }, error: unknown, startedAt: number) => {
          lastError = error;
          const count = (peerBackoff.get(peer.address)?.failures ?? 0) + 1;
          peerBackoff.set(peer.address, { failures: count, until: Date.now() + backoffDelay(count) });
          const message = syncErrorMessage(error);
          const kind = failureKind(error);
          recordFailure(kind, name, peer.address, message);
          record(peer.address, name, false, message);
          const signature = 'error:' + name + '@' + peer.address + ':' + message;
          if (signature !== lastLogSignature) {
            lastLogSignature = signature;
            pushSyncLog({
              at: Date.now(),
              peer: name,
              ok: false,
              pulled: 0,
              pushed: 0,
              ms: Date.now() - startedAt,
              message,
              kind,
            });
          }
        };
        if (
          !winner &&
          activeCandidates.length >= 2 &&
          probeErrors.size === activeCandidates.length &&
          !signal.aborted
        ) {
          for (const peer of activeCandidates) {
            attempted++;
            recordPeerError(peer, probeErrors.get(peer.address), started);
          }
        } else
          for (const peer of ordered) {
            if (signal.aborted) break;
            const state = peerBackoff.get(peer.address);

            if (state && state.until > Date.now() && candidates.length > 1) {
              skipped++;
              continue;
            }
            attempted++;
            const startedAt = Date.now();
            syncStatus.activePeer = peer.address;
            try {
              const reachable = await syncPeerWithRetry(peer.address, signal, () => {
                connected = true;
                syncStatus.connected = true;
              });
              if (reachable?.deviceId) deviceIdByName.set(name, reachable.deviceId);
              peerBackoff.delete(peer.address);
              succeeded += 1;
              deviceOk = true;
              okAddresses.push(peer.address);
              record(peer.address, name, true, '');
              break;
            } catch (error) {
              if (signal.aborted) break;
              recordPeerError(peer, error, startedAt);
            }
          }

        if (deviceOk) deviceFailures.delete(name);
        else {
          const message = lastError
            ? syncErrorMessage(lastError)
            : attempted
              ? t('连接超时（5 秒）。')
              : deviceFailures.get(name) || t('对端暂时不可达，正在退避重试。');
          deviceFailures.set(name, message);
          failures.push(name + '（' + candidates.map(peer => peer.address).join(' / ') + '）：' + message);
        }
      }
    } finally {
      lastOkAddresses = okAddresses;
      syncStatus.connected = connected && !signal.aborted;
      syncStatus.okPeers = succeeded;
      syncStatus.failedPeers = failures.length;
      syncStatus.peers = peerResults;
      syncStatus.activePeer = '';
      syncStatus.error = failures.join('；');
      if (failures.length) {
        const signature = 'fail:' + failures.join('|');
        if (signature !== lastFailureSignature) {
          lastFailureSignature = signature;
          writeLog(t('同步失败'), failures.join('；'));
        }
      } else lastFailureSignature = '';
      const day = new Date().toISOString().slice(0, 10);

      if (!failures.length && succeeded > 0 && day !== lastHeartbeatDay) {
        lastHeartbeatDay = day;
        writeLog(
          t('同步心跳'),
          JSON.stringify({
            ok: true,
            peers: peers.length,
            devices: devices.size,
            lastOk: syncStatus.lastOk,
            at: started,
            version: getVersion(),
          }),
        );
      }
      syncStatus.lastCycle = {
        pulled: syncStatus.pulled - beforePull,
        pushed: syncStatus.pushed - beforePush,
        ms: Date.now() - started,
        failed: failures.length,
      };
      syncStatus.running = false;
    }
  }

  const failureEvents: Array<{ at: number; kind: SyncFailureKind; peer: string; address: string; message: string }> =
    [];
  const failureCounts: Partial<Record<SyncFailureKind, number>> = {};
  let failureTotal = 0;
  function recordFailure(kind: SyncFailureKind, peer: string, address: string, message: string) {
    failureTotal += 1;
    failureCounts[kind] = (failureCounts[kind] ?? 0) + 1;
    failureEvents.unshift({ at: Date.now(), kind, peer, address, message });
    if (failureEvents.length > 20) failureEvents.length = 20;
  }
  function failureState() {
    return { total: failureTotal, counts: { ...failureCounts }, recent: [...failureEvents] };
  }

  function registerIpc(ipcMain: Pick<IpcMain, 'handle'>) {
    registerSyncIpc(ipcMain, {
      contentSync,
      conflictsDir,
      syncDeviceId,
      syncStatus,
      call,
      waitForDatabase,
      isDatabaseRunning,
      isLibrarySyncEnabled: librarySyncAllowed,
      isMainWindow,
      canHandleConflicts,
      isEditingElsewhere,
      getConfig: () => syncConfig,
      setConfig: next => {
        syncConfig = next;
      },
      getPassphrase: () => syncPassphrase,
      setPassphrase: next => {
        syncPassphrase = next;
      },
      getDeviceName: () => syncDeviceName,
      setDeviceName: next => {
        syncDeviceName = next;
      },
      isServerListening: () => Boolean(syncServer?.listening),
      abortAndWaitCycle: async () => {
        cycleController?.abort();
        await activeSyncCycle;
      },
      startSyncServer,
      syncDiscoveryLifecycle,
      scheduleSync,
      runSyncCycle,
      nudgePeersToPull,
      clearPeerBackoff: () => peerBackoff.clear(),
      listScheduleConflicts,
      readScheduleConflict,
      archiveConflict,
      readContentHistory,
      appendContentHistory,
      refreshPendingCounts,
      failureState,
      isChangePushBusy: () => changePush.busy(),
    });
  }

  function syncDiscoveryLifecycle() {
    const shouldRun =
      syncConfig.enabled && librarySyncAllowed() && Boolean(syncPassphrase) && syncConfig.peers.length > 0;
    if (!shouldRun) {
      lanDiscovery?.close();
      lanDiscovery = undefined;
      return;
    }
    if (lanDiscovery) return;
    try {
      lanDiscovery = createLanDiscovery({
        deviceId: syncDeviceId,
        name: () => syncDeviceName,
        port: () => syncConfig.port,
        staticAddresses: () =>
          localAddresses()
            .filter(item => !isVirtualInterface(item.kind))
            .map(item => item.address),
        unicastTargets: () => syncConfig.peers.map(peer => peer.address.split(':')[0]).filter(Boolean),

        cacheFile: join(stateDir, 'sync-discovered.json'),
        onAnnounce: peer => {
          const name =
            [...deviceIdByName.entries()].find(([, id]) => id === peer.deviceId)?.[0] ??
            syncConfig.peers.find(item => peer.addresses.includes(item.address.split(':')[0]))?.name;
          if (name) {
            deviceIdByName.set(name, peer.deviceId);
            clearDeviceBackoff(name);
            for (const address of peer.addresses) peerBackoff.delete(address + ':' + peer.port);
            scheduleSync();
          }
          if (announcedDevices.has(peer.deviceId)) return;
          announcedDevices.add(peer.deviceId);
          writeLog(
            t('局域网发现对端'),
            JSON.stringify({ device: peer.name || peer.deviceId, addresses: peer.addresses, port: peer.port }),
          );
        },
      });

      for (const peer of lanDiscovery.snapshot()) {
        const match = syncConfig.peers.find(item => peer.addresses.includes(item.address.split(':')[0]));
        if (match && !deviceIdByName.has(match.name)) deviceIdByName.set(match.name, peer.deviceId);
      }
    } catch {
      // 局域网发现缓存尚未生成时忽略
    }
  }

  async function loadSettings() {
    const saved = await call<{ startEnabled?: boolean; port?: number; peers?: unknown }>('settingGet', {
      key: 'syncSettings',
    });
    const startEnabled = saved?.startEnabled ?? syncDefault.startEnabled;
    syncConfig = {
      enabled: startEnabled,
      startEnabled,
      port: saved?.port || syncDefault.port,
      peers: normalizePeers(saved?.peers),
    };

    try {
      const savedName = await call<string | null>('settingGet', { key: 'syncDeviceName' });
      if (savedName) syncDeviceName = String(savedName);
    } catch (error) {
      writeLog('sync:load-device-name', error);
    }

    try {
      const secret = await call<{ pass?: string } | null>('settingGet', { key: 'syncSecret' });
      if (secret?.pass) syncPassphrase = Buffer.from(secret.pass, 'base64').toString('utf8');
    } catch (error) {
      writeLog('sync:load-secret', error);
    }
    await startSyncServer();
    syncDiscoveryLifecycle();

    await listScheduleConflicts().catch(error => writeLog('sync:list-conflicts', error));

    await refreshSettingsConflicts();
    await refreshPendingCounts();
    scheduleAutomaticSync();
    scheduleSync();

    const collectGarbage = () => {
      void call<{ nodes: number; versions: number; skipped: string; memory?: number }>('syncContentGc', {
        olderThanMs: 90 * 24 * 60 * 60 * 1000,
        requiredPeerIds: syncConfig.peers.map(peer => deviceIdByName.get(peer.name) || ''),
      })
        .then(result => {
          if (result?.versions || result?.memory) writeLog(t('版本回收'), JSON.stringify(result));
        })
        .catch(error => writeLog('sync:content-gc', error));
    };
    collectGarbage();
    setInterval(collectGarbage, 24 * 60 * 60 * 1000).unref();
  }

  async function refreshLibrarySyncState() {
    cycleController?.abort();
    await activeSyncCycle;
    syncStatus.connected = false;
    syncStatus.error = '';
    await startSyncServer();
    syncDiscoveryLifecycle();
    if (syncConfig.enabled && librarySyncAllowed()) scheduleSync();
  }

  return {
    registerIpc,
    loadSettings,
    refreshLibrarySyncState,
    notifyLocalChange,
    stopDiscovery: () => {
      changePush.stop();
      lanDiscovery?.close();
    },
  };
}
