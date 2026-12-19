// 本机回溯核对记录只用于展示。每次传输仍独立核验共享权限、设备和恢复代次。
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RestoreChecks } from '../../core/model';
import { libraryDeclaration } from '../auth-transport';
import { uuid } from './share-book';
import type { RuntimeState } from './state-store';

const pathFor = (state: RuntimeState) => join(state.deps.stateDir, 'restore-checks.json');

function accepted(state: RuntimeState, id: string, inviteId: string) {
  const row = state.shares.find(inviteId);
  return row?.status === 'accepted' && !row.queued && row.sharedId === state.sharedId && row.deviceId === id;
}

export async function loadRestoreChecks(state: RuntimeState): Promise<RestoreChecks | undefined> {
  const { sharedId, deps } = state;
  if (!deps.requirePriorityScale || !uuid(sharedId)) return;
  let generation;
  try {
    generation = (await libraryDeclaration(deps.call)).restoreGeneration;
  } catch (error) {
    deps.writeLog('sync:restore-checks', error);
    return;
  }
  const result: RestoreChecks = { sharedId, generation: generation ?? null, peers: [] };
  const file = pathFor(state);
  try {
    if (!existsSync(file) || statSync(file).size > 1024 * 1024) return generation ? result : undefined;
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (
      saved.local !== state.deviceId ||
      saved.sharedId !== sharedId ||
      saved.generation !== result.generation ||
      !Array.isArray(saved.peers)
    )
      return generation ? result : undefined;
    const seen = new Set<string>();
    for (const entry of saved.peers) {
      const { deviceId, inviteId, at, matched } = entry ?? {};
      if (
        !uuid(deviceId) ||
        !uuid(inviteId) ||
        typeof matched !== 'boolean' ||
        !Number.isSafeInteger(at) ||
        at <= 0 ||
        seen.has(deviceId)
      )
        return { ...result, peers: [] };
      if ((!generation && matched) || !accepted(state, deviceId, inviteId)) continue;
      seen.add(deviceId);
      result.peers.push({ deviceId, inviteId, at, matched });
    }
  } catch (error) {
    deps.writeLog('sync:restore-checks', error);
    result.peers = [];
  }
  return generation || result.peers.length ? result : undefined;
}

export function recordRestoreCheck(state: RuntimeState, deviceId: string, inviteId: string, matched: boolean) {
  if (!state.deps.requirePriorityScale || !state.sharedId || !accepted(state, deviceId, inviteId)) return;
  const checks = state.status.restoreChecks ?? { sharedId: state.sharedId, generation: null, peers: [] };
  if (state.sharedId !== checks.sharedId || (!checks.generation && matched && !checks.peers.length)) return;
  const existing = checks.peers.find(p => p.deviceId === deviceId && p.inviteId === inviteId);
  if (existing?.matched === matched || (!existing && !checks.generation && matched)) return;
  const peers = checks.peers.filter(p => p.deviceId !== deviceId && accepted(state, p.deviceId, p.inviteId));
  if (checks.generation || !matched) peers.push({ deviceId, inviteId, matched, at: Date.now() });
  const next = { ...checks, peers };
  state.status.restoreChecks = checks.generation || peers.length ? next : undefined;
  const file = pathFor(state),
    tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify({ ...next, local: state.deviceId }), { flag: 'wx' });
    renameSync(tmp, file);
  } catch (error) {
    state.deps.writeLog('sync:restore-checks', error);
    try {
      unlinkSync(tmp);
    } catch {}
  }
}
