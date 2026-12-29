/** 前台与后台复用相同的库级配置、状态目录和冲突存储，绝不复制设备身份。 */
import { mkdirSync } from 'node:fs';
import { loadRestoreChecks } from './restore-checks';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { defaultSyncPort, normalizePeers } from '../auth-transport';
import { createConflictFiles } from '../conflicts';
import {
  createRuntimeState,
  type RuntimeState,
  type runtimeIdentity,
  type SyncDependencies,
  syncDefault,
} from './state-store';

export function syncPaths(deps: SyncDependencies, id: string, root?: string) {
  const stateDir = root ? join(root, 'sync') : id === 'default' ? deps.stateDir : join(deps.stateDir, 'libraries', id);
  mkdirSync(stateDir, { recursive: true });
  return { stateDir, dataDir: root || id !== 'default' ? stateDir : deps.dataDir };
}

export function createSessionState(deps: SyncDependencies, identity: ReturnType<typeof runtimeIdentity>) {
  const state = createRuntimeState(deps, identity);
  const { dataDir, call, writeLog } = deps;
  const conflicts = createConflictFiles({
    dataDir,
    call,
    writeLog,
    onConflictCount: count => {
      if (deps.isDatabaseRunning()) state.status.conflicts = count;
    },
  });
  // 前台、后台、主动拉取和被动入站共用此会话。相反裁决也会新增争议，即使 applied 为零。
  state.deps = {
    ...deps,
    call: async <T = unknown>(action: string, payload?: unknown) => {
      const result = await call<T>(action, payload);
      const choices = action === 'syncApplyDecisions';
      const replay = action === 'syncApplyOps' || action === 'syncReplayPending';
      // 失败后的下一次交换可以没有任何新增操作。只在需要补读时重试，不增加窗口轮询开销。
      if (choices || replay || action === 'syncDecisions') {
        const reply = result as { applied?: number; errors?: unknown[] };
        // 新评分或阅读也会使旧冲突过期。没有未决时不在每包操作上重扫。
        const changed = choices
          ? reply?.applied || reply?.errors?.length
          : state.status.conflicts > 0 && reply?.applied;
        if (changed || conflicts.needsScheduleCount()) await conflicts.refreshScheduleCount();
      }
      return result;
    },
  };
  state.conflicts = conflicts;
  return { state, conflicts };
}

export async function readSyncSettings(state: RuntimeState) {
  const { call, writeLog } = state.deps;
  state.status.restoreChecks = await loadRestoreChecks(state);
  state.passphrase = '';
  state.deviceName = hostname();
  const saved = await call<{ startEnabled?: boolean; port?: number; peers?: unknown }>('settingGet', {
    key: 'syncSettings',
  });
  const startEnabled = saved?.startEnabled ?? syncDefault.startEnabled;
  state.config = {
    // 已明确恢复的前台或后台库不再被旧的启动偏好挡住。
    enabled:
      startEnabled ||
      (!!(state.deps.pauseOnOpen || state.deps.globalPauseOnOpen) &&
        !state.deps.isGlobalPaused?.() &&
        state.deps.isLibrarySyncEnabled?.() === true),
    startEnabled,
    port: saved?.port && saved.port !== syncDefault.port ? saved.port : defaultSyncPort(),
    peers: normalizePeers(saved?.peers),
  };

  const profile = state.deps.deviceProfile?.read();
  if (profile) {
    state.config.port = profile.port;
    state.deviceName = profile.name;
    state.passphrase = profile.passphrase;
    return;
  }
  try {
    const savedName = await call<string | null>('settingGet', { key: 'syncDeviceName' });
    if (savedName) state.deviceName = String(savedName);
  } catch (error) {
    if (state.deps.deviceProfile) throw error;
    writeLog('sync:load-device-name', error);
  }

  try {
    const secret = await call<{ pass?: string } | null>('settingGet', { key: 'syncSecret' });
    if (secret?.pass) state.passphrase = Buffer.from(secret.pass, 'base64').toString('utf8');
  } catch (error) {
    if (state.deps.deviceProfile) throw error;
    writeLog('sync:load-secret', error);
  }
}
