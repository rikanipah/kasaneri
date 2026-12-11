/** 同步服务器与局域网发现的生命周期：HTTP 监听、对端播报匹配与地址退避清理。 */
import { join } from 'node:path';
import { t } from '../../core/i18n';
import { createLanDiscovery, createSyncHttpServer, isVirtualInterface, localAddresses } from '../auth-transport';
import { scheduleSync } from './round-scheduler';
import { librarySyncAllowed, refreshPendingCounts, refreshSettingsConflicts, type RuntimeState } from './state-store';

export async function startSyncServer(state: RuntimeState): Promise<void> {
  if (state.server) {
    const previous = state.server;
    state.server = null;
    if (previous.listening)
      await new Promise<void>((resolve, reject) => {
        previous.close(error => (error ? reject(error) : resolve()));
        previous.closeAllConnections();
      });
  }
  if (!state.config.enabled || !librarySyncAllowed(state)) return;
  const deps = state.deps;
  const server = createSyncHttpServer({
    contentSync: deps.contentSync,
    passphrase: () => state.passphrase,
    verify: state.verify,
    waitForDatabase: deps.waitForDatabase,
    call: deps.call,
    getVersion: deps.getVersion,
    getBuild: deps.getBuild,
    deviceId: state.deviceId,
    promoteLegacyDecisions: () => state.conflicts!.promoteLegacyDecisions(),
    writeConflicts: (conflicts, peer) => state.conflicts!.writeConflicts(conflicts, peer),
    peerSeen: info => handlePeerSeen(state, info),
    settingsChanged: () => {
      void refreshSettingsConflicts(state);
    },
    stateChanged: () => {
      void refreshPendingCounts(state);
    },
    onError: error => {
      state.status.error = error instanceof Error ? error.message : String(error);
    },
  });
  state.server = server;
  await new Promise<void>(resolve => {
    const settled = () => {
      server.off('listening', settled);
      server.off('error', settled);
      resolve();
    };
    server.once('listening', settled);
    server.once('error', settled);
    server.listen({ port: state.config.port, host: state.passphrase ? undefined : '127.0.0.1' });
  });
}

export function clearDeviceBackoff(state: RuntimeState, deviceName?: string, remoteIp?: string): void {
  if (deviceName) {
    for (const peer of state.config.peers) {
      if (peer.name === deviceName) state.peerBackoff.delete(peer.address);
    }
    const learned = state.deviceIdByName.get(deviceName);
    if (learned) {
      for (const address of state.discovery?.addressesFor(learned) ?? []) state.peerBackoff.delete(address);
    }
  }
  if (remoteIp) {
    const prefix = remoteIp + ':';
    for (const key of [...state.peerBackoff.keys()]) {
      if (key.startsWith(prefix)) state.peerBackoff.delete(key);
    }
  }
}

export function handlePeerSeen(
  state: RuntimeState,
  info: { remoteIp: string; deviceId?: string; name?: string; port?: number; nudge: boolean },
): void {
  let matchedName: string | undefined;
  if (info.deviceId) {
    matchedName = [...state.deviceIdByName.entries()].find(([, id]) => id === info.deviceId)?.[0];
  }
  if (!matchedName && info.remoteIp) {
    matchedName = state.config.peers.find(peer => peer.address.split(':')[0] === info.remoteIp)?.name;
  }
  if (!matchedName) {
    const uniqueNames = [...new Set(state.config.peers.map(peer => peer.name))];
    if (uniqueNames.length === 1) {
      const onlyName = uniqueNames[0];
      const ipPrefix = info.remoteIp.split('.').slice(0, 3).join('.');
      const sameSubnet = Boolean(
        ipPrefix &&
          info.remoteIp.includes('.') &&
          state.config.peers.some(peer => {
            const host = peer.address.split(':')[0];
            return host.includes('.') && host.split('.').slice(0, 3).join('.') === ipPrefix;
          }),
      );
      if ((info.name && info.name === onlyName) || sameSubnet) matchedName = onlyName;
    }
  }
  if (matchedName && info.deviceId) state.deviceIdByName.set(matchedName, info.deviceId);
  clearDeviceBackoff(state, matchedName, info.remoteIp);
  if (info.nudge && !matchedName) state.peerBackoff.clear();
  if (info.nudge) {
    scheduleSync(state);
  } else if (
    !state.status.connected ||
    state.status.failedPeers > 0 ||
    (matchedName ? state.deviceFailures.has(matchedName) : state.deviceFailures.size > 0)
  ) {
    scheduleSync(state);
  }
}

export function syncDiscoveryLifecycle(state: RuntimeState): void {
  const shouldRun =
    state.config.enabled && librarySyncAllowed(state) && Boolean(state.passphrase) && state.config.peers.length > 0;
  if (!shouldRun) {
    state.discovery?.close();
    state.discovery = undefined;
    return;
  }
  if (state.discovery) return;
  try {
    state.discovery = createLanDiscovery({
      deviceId: state.deviceId,
      name: () => state.deviceName,
      port: () => state.config.port,
      staticAddresses: () =>
        localAddresses()
          .filter(item => !isVirtualInterface(item.kind))
          .map(item => item.address),
      unicastTargets: () => state.config.peers.map(peer => peer.address.split(':')[0]).filter(Boolean),

      cacheFile: join(state.deps.stateDir, 'sync-discovered.json'),
      onAnnounce: peer => {
        const name =
          [...state.deviceIdByName.entries()].find(([, id]) => id === peer.deviceId)?.[0] ??
          state.config.peers.find(item => peer.addresses.includes(item.address.split(':')[0]))?.name;
        if (name) {
          state.deviceIdByName.set(name, peer.deviceId);
          clearDeviceBackoff(state, name);
          for (const address of peer.addresses) state.peerBackoff.delete(address + ':' + peer.port);
          scheduleSync(state);
        }
        if (state.announcedDevices.has(peer.deviceId)) return;
        state.announcedDevices.add(peer.deviceId);
        state.deps.writeLog(
          t('局域网发现对端'),
          JSON.stringify({ device: peer.name || peer.deviceId, addresses: peer.addresses, port: peer.port }),
        );
      },
    });

    for (const peer of state.discovery.snapshot()) {
      const match = state.config.peers.find(item => peer.addresses.includes(item.address.split(':')[0]));
      if (match && !state.deviceIdByName.has(match.name)) state.deviceIdByName.set(match.name, peer.deviceId);
    }
  } catch {
    // 局域网发现缓存尚未生成时忽略
  }
}
