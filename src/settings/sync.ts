/** 同步设置的版本、冲突与快照校验。 */
import { createHash } from 'node:crypto';
import type { SettingsConflict, SettingsReceiveResult, SettingsSnapshot } from '../core/models';
import { DEFAULT_SETTINGS, normalizeSettings, SYNC_SETTING_KEYS, type StudySettings } from './index';

export type { SettingsConflict, SettingsReceiveResult, SettingsSnapshot };

export { SYNC_SETTING_KEYS, isCompatibleFsrsPair } from './index';
const settingsKeySet = new Set<string>(SYNC_SETTING_KEYS);
export const SETTINGS_CONFLICT_PREFIX = 'settingsSyncConflict:';
export const MAX_SETTINGS_ANCESTORS = 32;
type SettingBranch = Pick<SettingsConflict, 'remote' | 'peer' | 'detectedAt'>;
export type SettingGroup = SettingsConflict & { alternatives?: SettingBranch[] };

/** 原单条冲突保留为首项，新增候选只存各自的快照、来源与发现时间。 */
export function settingBranches(group: SettingGroup | null): SettingBranch[] {
  if (!group) return [];
  return [group, ...(group.alternatives ?? [])].map(item => {
    const remote = validateSettingsSnapshot(item.remote);
    if (remote.key !== group.key) throw Error('Invalid setting snapshot');
    return { remote, peer: String(item.peer || ''), detectedAt: Number(item.detectedAt) || 0 };
  });
}

export function appendSettingBranch(
  prior: SettingBranch[],
  local: SettingsSnapshot,
  remote: SettingsSnapshot,
  peer: string,
  detectedAt: number,
): SettingGroup {
  const rid = settingVersionId(remote);
  const priorMatch = prior.find(item => settingVersionId(item.remote) === rid);
  const alternatives = prior.filter(
    item => settingVersionId(item.remote) !== rid && !remote.ancestors.includes(settingVersionId(item.remote)),
  );
  return {
    key: local.key,
    local,
    remote,
    peer: peer || priorMatch?.peer || '',
    detectedAt: priorMatch?.detectedAt ?? detectedAt,
    ...(alternatives.length ? { alternatives } : {}),
  };
}

export function presentSettingsGroup(group: SettingGroup, local: SettingsSnapshot): SettingsConflict[] {
  const branches = settingBranches(group);
  const ids = branches.map(item => settingVersionId(item.remote)).sort();
  return branches.map(({ remote, peer, detectedAt }) => ({
    key: local.key,
    local,
    remote,
    peer,
    detectedAt,
    choiceKey: 'settingChoice:' + settingsHash([local.key, local, remote, ids]),
  }));
}

/** 只移除已对齐的候选，保留无关分支及原有展示顺序。 */
export function remainingSettingGroup(prior: SettingBranch[], local: SettingsSnapshot): SettingGroup | null {
  const [first, ...alternatives] = prior.filter(
    item => item.remote.valueHash !== local.valueHash && !local.ancestors.includes(settingVersionId(item.remote)),
  );
  return first ? { key: local.key, local, ...first, ...(alternatives.length ? { alternatives } : {}) } : null;
}

/** 仅当远端同时覆盖当前值和所有未决分支，才允许走原快进逻辑。 */
export function pendingSettingAction(
  prior: SettingBranch[],
  local: SettingsSnapshot,
  remote: SettingsSnapshot,
  peer: string,
  now: number,
): 'normal' | 'skip' | { meta: SettingsSnapshot } | { conflict: SettingGroup } {
  const localId = settingVersionId(local),
    rid = settingVersionId(remote);
  if (
    !prior.length ||
    (remote.ancestors.includes(localId) &&
      prior.every(item => remote.ancestors.includes(settingVersionId(item.remote))))
  )
    return 'normal';
  if (localId === rid || local.ancestors.includes(rid) || prior.some(item => item.remote.ancestors.includes(rid)))
    return 'skip';
  if (prior.some(item => settingVersionId(item.remote) === rid && settingsHash(item.remote) === settingsHash(remote)))
    return 'skip';
  // 同值版本保留共同来源，手选后再遇到它时能识别已经覆盖。
  if (local.valueHash === remote.valueHash)
    return {
      meta: {
        ...local,
        ancestors: mergeAncestors([rid], remote.ancestors, local.ancestors).filter(id => id !== localId),
      },
    };
  return { conflict: appendSettingBranch(prior, local, remote, peer, now) };
}

export function selectedSettingBranch(group: SettingGroup, selection?: SettingsSnapshot) {
  const branches = settingBranches(group);
  if (branches.length >= MAX_SETTINGS_ANCESTORS || (!selection && branches.length > 1))
    throw Error('Invalid setting selection');
  const remote = selection
    ? branches.find(item => settingVersionId(item.remote) === settingVersionId(selection))?.remote
    : branches[0]?.remote;
  if (!remote) throw Error('Invalid setting selection');
  return { remote, versions: branches.map(item => item.remote) };
}

export function readStudySetting<K extends keyof StudySettings>(obj: StudySettings, key: K): StudySettings[K] {
  return obj[key];
}

export function writeStudySetting<K extends keyof StudySettings>(
  obj: StudySettings,
  key: K,
  value: StudySettings[K],
): void {
  obj[key] = value;
}

export function settingsHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function settingVersionId(item: Pick<SettingsSnapshot, 'updatedAt' | 'deviceId' | 'valueHash'>): string {
  return `${item.updatedAt}:${item.deviceId}:${item.valueHash.slice(0, 16)}`;
}
export function mergeAncestors(...lists: Array<readonly string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (typeof item !== 'string' || !item || item.length > 200 || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
      if (out.length >= MAX_SETTINGS_ANCESTORS) return out;
    }
  }
  return out;
}
export function isSyncSettingKey(key: string): key is keyof StudySettings {
  return settingsKeySet.has(key);
}
export function normalizeIncomingSetting(key: string, value: unknown): unknown {
  if (!isSyncSettingKey(key)) throw Error('Setting is not synchronized');
  const normalized = normalizeSettings({ ...DEFAULT_SETTINGS, [key]: value });
  return readStudySetting(normalized, key);
}
export function validateSettingsSnapshot(input: unknown): SettingsSnapshot {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Invalid setting snapshot');
  const item = input as Record<string, unknown>;
  if (
    typeof item.key !== 'string' ||
    !settingsKeySet.has(item.key) ||
    !Number.isSafeInteger(item.updatedAt) ||
    Number(item.updatedAt) < 0 ||
    typeof item.deviceId !== 'string' ||
    !item.deviceId ||
    item.deviceId.length > 128 ||
    typeof item.valueHash !== 'string' ||
    !item.valueHash
  )
    throw Error('Invalid setting snapshot');
  if (item.ancestors !== undefined) {
    if (
      !Array.isArray(item.ancestors) ||
      item.ancestors.length > MAX_SETTINGS_ANCESTORS ||
      item.ancestors.some(entry => typeof entry !== 'string' || !entry || entry.length > 200)
    )
      throw Error('Invalid setting snapshot');
  }
  const normalized = normalizeIncomingSetting(item.key, item.value);
  if (settingsHash(normalized) !== item.valueHash) throw Error('Setting hash mismatch');
  return {
    key: item.key,
    value: normalized,
    updatedAt: Number(item.updatedAt),
    deviceId: item.deviceId,
    valueHash: item.valueHash,
    ancestors: mergeAncestors(item.ancestors as string[] | undefined),
  };
}
export function shouldTakeRemote(
  local: Pick<SettingsSnapshot, 'updatedAt' | 'deviceId'>,
  remote: Pick<SettingsSnapshot, 'updatedAt' | 'deviceId'>,
): boolean {
  return (
    remote.updatedAt > local.updatedAt ||
    (remote.updatedAt === local.updatedAt && remote.deviceId.localeCompare(local.deviceId) > 0)
  );
}
