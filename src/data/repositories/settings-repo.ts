/** 管理设置元数据、版本链和跨设备设置冲突。 */
import { t } from '../../core/i18n';
import { randomBytes } from 'node:crypto';
import { isRetiredSetting } from '../../settings/legacy';
import { DEFAULT_SETTINGS, normalizeSettings, type StudySettings } from '../../settings';
import {
  SETTINGS_CONFLICT_PREFIX,
  appendSettingBranch,
  presentSettingsGroup,
  pendingSettingAction,
  remainingSettingGroup,
  selectedSettingBranch,
  settingBranches,
  type SettingGroup,
  SYNC_SETTING_KEYS,
  isCompatibleFsrsPair,
  isSyncSettingKey,
  mergeAncestors,
  readStudySetting,
  settingVersionId,
  settingsHash,
  shouldTakeRemote,
  validateSettingsSnapshot,
  type SettingsConflict,
  type SettingsReceiveResult,
  type SettingsSnapshot,
} from '../../settings/sync';
import type { SqlCore } from '../connection';
import type { DeckSettingsSync } from './deck-settings-sync';

type SettingsMetaRow = {
  key: string;
  updated_at: number;
  device_id: string;
  value_hash: string;
  ancestors: string;
};

type SettingsValueRow = {
  key: string;
  value: string;
};

export class SettingsRepository {
  constructor(
    private readonly sql: SqlCore,
    private readonly decks: DeckSettingsSync,
  ) {}
  localSettingsDeviceId(preferred?: string): string {
    const candidate = typeof preferred === 'string' ? preferred.trim().slice(0, 128) : '';
    const existing = String(this.sql.getSetting('settingsLocalDeviceId') || '').trim();
    if (candidate) {
      if (!existing) this.sql.setSetting('settingsLocalDeviceId', candidate);
      return candidate;
    }
    if (existing) return existing;
    const created = randomBytes(16).toString('hex');
    this.sql.setSetting('settingsLocalDeviceId', created);
    return created;
  }

  private readSettingsMetaMap(): Map<
    string,
    { updatedAt: number; deviceId: string; valueHash: string; ancestors: string[] }
  > {
    const rows = this.sql
      .query('SELECT key,updated_at,device_id,value_hash,ancestors FROM settings_meta')
      .all() as SettingsMetaRow[];
    const map = new Map<string, { updatedAt: number; deviceId: string; valueHash: string; ancestors: string[] }>();
    for (const row of rows) {
      if (!isSyncSettingKey(row.key)) continue;
      let ancestors: string[] = [];
      try {
        const parsed = JSON.parse(String(row.ancestors || '[]'));
        if (Array.isArray(parsed)) ancestors = mergeAncestors(parsed);
      } catch {
        // 损坏祖先列表降级为空数组
      }
      map.set(String(row.key), {
        updatedAt: Number(row.updated_at) || 0,
        deviceId: String(row.device_id || ''),
        valueHash: String(row.value_hash || ''),
        ancestors,
      });
    }
    return map;
  }

  private writeSettingsMeta(
    snapshot: Pick<SettingsSnapshot, 'key' | 'updatedAt' | 'deviceId' | 'valueHash' | 'ancestors'>,
  ): void {
    this.sql
      .query(`INSERT INTO settings_meta(key,updated_at,device_id,value_hash,ancestors) VALUES(?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET updated_at=excluded.updated_at,device_id=excluded.device_id,value_hash=excluded.value_hash,ancestors=excluded.ancestors`)
      .run(
        snapshot.key,
        snapshot.updatedAt,
        snapshot.deviceId,
        snapshot.valueHash,
        JSON.stringify(mergeAncestors(snapshot.ancestors)),
      );
  }

  private readCurrentStudySettings(): StudySettings {
    const stored = this.sql.getSetting('studySettings');
    const fontSize = this.sql.getSetting('fontSize'),
      theme = this.sql.getSetting('theme');
    return normalizeSettings({
      ...DEFAULT_SETTINGS,
      ...(stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}),
      ...(fontSize !== null && fontSize !== undefined ? { fontSize } : {}),
      ...(theme !== null && theme !== undefined ? { theme } : {}),
    });
  }

  recordSyncedSettingChanges(
    previous: StudySettings,
    next: StudySettings,
    now = Date.now(),
    deviceId?: string,
  ): string[] {
    const prevNorm = normalizeSettings(previous),
      nextNorm = normalizeSettings(next);
    const changedKeys = SYNC_SETTING_KEYS.filter(
      key => settingsHash(readStudySetting(prevNorm, key)) !== settingsHash(readStudySetting(nextNorm, key)),
    );
    if (!changedKeys.length) return [];
    const write = () => {
      const dev = this.localSettingsDeviceId(deviceId);
      const metaMap = this.readSettingsMetaMap();
      for (const key of changedKeys) {
        const prevVal = readStudySetting(prevNorm, key),
          nextVal = readStudySetting(nextNorm, key);
        const prevHash = settingsHash(prevVal),
          nextHash = settingsHash(nextVal);
        const existing = metaMap.get(key);
        const ancestors = existing
          ? mergeAncestors([settingVersionId(existing)], existing.ancestors)
          : prevHash !== settingsHash(readStudySetting(DEFAULT_SETTINGS, key))
            ? mergeAncestors([settingVersionId({ updatedAt: 1, deviceId: dev, valueHash: prevHash })])
            : [];
        const updatedAt = Math.max(Math.floor(now), (existing?.updatedAt ?? 0) + 1);
        const nextSnap: SettingsSnapshot = {
          key,
          value: nextVal,
          updatedAt,
          deviceId: dev,
          valueHash: nextHash,
          ancestors,
        };
        const conflictKey = SETTINGS_CONFLICT_PREFIX + key;
        const conflict = this.sql.getSetting(conflictKey) as SettingGroup | null;
        if (conflict && conflict.remote) {
          const prior = settingBranches(conflict);
          const same = prior.filter(item => item.remote.valueHash === nextHash).map(item => item.remote);
          nextSnap.ancestors = mergeAncestors(
            same.map(settingVersionId),
            nextSnap.ancestors,
            ...same.map(v => v.ancestors),
          );
          const remaining = remainingSettingGroup(prior, nextSnap);
          if (remaining) this.sql.setSetting(conflictKey, remaining);
          else this.sql.query('DELETE FROM settings WHERE key=?').run(conflictKey);
        }
        this.writeSettingsMeta(nextSnap);
      }
    };
    if (this.sql.db.isTransaction) write();
    else this.sql.transaction(write);
    return changedKeys;
  }

  exportSyncedSettings(deviceId?: string): SettingsSnapshot[] {
    const current = this.readCurrentStudySettings();
    const metaMap = this.readSettingsMetaMap();
    const snapshots: SettingsSnapshot[] = [];
    let dev = '';
    const getDev = () => dev || (dev = this.localSettingsDeviceId(deviceId));
    const toPersist: SettingsSnapshot[] = [];
    for (const key of SYNC_SETTING_KEYS) {
      const value = readStudySetting(current, key);
      const valueHash = settingsHash(value);
      const meta = metaMap.get(key);
      if (meta) {
        const snap: SettingsSnapshot = {
          key,
          value,
          updatedAt: meta.updatedAt,
          deviceId: meta.deviceId || getDev(),
          valueHash,
          ancestors: meta.ancestors,
        };
        if (meta.valueHash !== valueHash || !meta.deviceId) toPersist.push(snap);
        snapshots.push(snap);
      } else if (valueHash !== settingsHash(readStudySetting(DEFAULT_SETTINGS, key))) {
        const snap: SettingsSnapshot = { key, value, updatedAt: 1, deviceId: getDev(), valueHash, ancestors: [] };
        toPersist.push(snap);
        snapshots.push(snap);
      }
    }
    if (toPersist.length) {
      this.sql.transaction(() => {
        for (const snap of toPersist) this.writeSettingsMeta(snap);
      });
    }
    return snapshots;
  }

  receiveSyncedSettings(incoming: unknown[], peer = '', deviceId?: string): SettingsReceiveResult {
    if (!Array.isArray(incoming) || incoming.length > SYNC_SETTING_KEYS.length * 2)
      throw Error(t('同步设置批次无效。'));
    const validByKey = new Map<string, SettingsSnapshot>();
    let rejected = 0;
    for (const item of incoming) {
      try {
        if (item && typeof item === 'object' && 'key' in item && isRetiredSetting(item.key)) continue;
        const snap = validateSettingsSnapshot(item);
        const prev = validByKey.get(snap.key);
        if (!prev || shouldTakeRemote(prev, snap)) validByKey.set(snap.key, snap);
      } catch {
        rejected++;
      }
    }
    const applied: string[] = [];
    const conflicts: SettingsConflict[] = [];
    let skipped = 0;
    this.sql.transaction(() => {
      const current = this.readCurrentStudySettings();
      const metaMap = this.readSettingsMetaMap();
      const dev = this.localSettingsDeviceId(deviceId);
      const fastForward = new Map<keyof StudySettings, SettingsSnapshot>();
      const metaOnly = new Map<string, SettingsSnapshot>();
      const clearConflicts = new Set<string>();
      const newConflicts = new Map<string, SettingGroup>();
      const baselineToPersist: SettingsSnapshot[] = [];
      const now = Date.now();

      for (const remote of validByKey.values()) {
        const key = remote.key;
        if (!isSyncSettingKey(key)) continue;
        const localValue = readStudySetting(current, key);
        const localHash = settingsHash(localValue);
        const prior = settingBranches(this.sql.getSetting(SETTINGS_CONFLICT_PREFIX + key) as SettingGroup | null);
        let meta = metaMap.get(key);
        if (!meta) {
          if (!prior.length && localHash === remote.valueHash) {
            metaOnly.set(key, remote);
            clearConflicts.add(key);
            skipped++;
            continue;
          }
          if (!prior.length && localHash === settingsHash(readStudySetting(DEFAULT_SETTINGS, key))) {
            fastForward.set(key, remote);
            clearConflicts.add(key);
            continue;
          }

          const baseline: SettingsSnapshot = {
            key,
            value: localValue,
            updatedAt: 1,
            deviceId: dev,
            valueHash: localHash,
            ancestors: [],
          };
          baselineToPersist.push(baseline);
          meta = {
            updatedAt: baseline.updatedAt,
            deviceId: baseline.deviceId,
            valueHash: baseline.valueHash,
            ancestors: baseline.ancestors,
          };
        }
        const localSnap: SettingsSnapshot = {
          key,
          value: localValue,
          updatedAt: meta.updatedAt,
          deviceId: meta.deviceId || dev,
          valueHash: localHash,
          ancestors: meta.ancestors,
        };
        const localId = settingVersionId(localSnap),
          remoteId = settingVersionId(remote);
        const pending = pendingSettingAction(prior, localSnap, remote, peer, now);
        if (pending !== 'normal') {
          if (pending === 'skip') skipped++;
          else if ('meta' in pending) {
            metaOnly.set(key, pending.meta);
            const remaining = remainingSettingGroup(prior, pending.meta);
            if (remaining) this.sql.setSetting(SETTINGS_CONFLICT_PREFIX + key, remaining);
            else clearConflicts.add(key);
            skipped++;
          } else newConflicts.set(key, pending.conflict);
          continue;
        }
        if (localId === remoteId) {
          clearConflicts.add(key);
          skipped++;
          continue;
        }
        if (remote.ancestors.includes(localId)) {
          fastForward.set(key, remote);
          clearConflicts.add(key);
          continue;
        }
        if (localSnap.ancestors.includes(remoteId)) {
          skipped++;
          continue;
        }
        if (localSnap.valueHash === remote.valueHash) {
          const winner = shouldTakeRemote(localSnap, remote) ? remote : localSnap;
          const loserId = winner === remote ? localId : remoteId;
          const merged: SettingsSnapshot = {
            ...winner,
            ancestors: mergeAncestors(winner.ancestors, [loserId], localSnap.ancestors, remote.ancestors),
          };
          metaOnly.set(key, merged);
          clearConflicts.add(key);
          skipped++;
          continue;
        }
        newConflicts.set(key, appendSettingBranch(prior, localSnap, remote, peer, now));
      }

      const candidateRaw = new Map<string, unknown>(Object.entries(current));
      for (const [key, snap] of fastForward) candidateRaw.set(key, snap.value);
      const rawVersion = candidateRaw.get('fsrsVersion');
      const fsrsVersion = rawVersion === 'FSRS-6' || rawVersion === 'FSRS-7' ? rawVersion : current.fsrsVersion;
      const rawWeights = candidateRaw.get('fsrsWeights');
      const fsrsWeights = Array.isArray(rawWeights) ? rawWeights.map(Number) : current.fsrsWeights;
      if (!isCompatibleFsrsPair(fsrsVersion, fsrsWeights)) {
        const hasVersion = fastForward.has('fsrsVersion'),
          hasWeights = fastForward.has('fsrsWeights');
        if (hasVersion && hasWeights) {
          fastForward.delete('fsrsVersion');
          fastForward.delete('fsrsWeights');
          rejected += 2;
        } else {
          for (const key of ['fsrsVersion', 'fsrsWeights'] as const) {
            const remote = fastForward.get(key);
            if (!remote) continue;
            fastForward.delete(key);
            clearConflicts.delete(key);
            const meta = metaMap.get(key);
            const localValue = readStudySetting(current, key),
              localHash = settingsHash(localValue);
            const localSnap: SettingsSnapshot = {
              key,
              value: localValue,
              updatedAt: meta?.updatedAt ?? 1,
              deviceId: meta?.deviceId || dev,
              valueHash: localHash,
              ancestors: meta?.ancestors ?? [],
            };
            newConflicts.set(key, { key, local: localSnap, remote, peer, detectedAt: now });
          }
        }
      }

      const finalRaw = new Map<string, unknown>(Object.entries(current));
      for (const [key, snap] of fastForward) finalRaw.set(key, snap.value);
      const validated = normalizeSettings(Object.fromEntries(finalRaw));

      for (const baseline of baselineToPersist) this.writeSettingsMeta(baseline);
      if (fastForward.size > 0) {
        this.sql.setSetting('studySettings', validated);
        if (fastForward.has('fsrsVersion')) this.decks.assertCompatibleWeights();
        for (const [key, snap] of fastForward) {
          this.writeSettingsMeta(snap);
          applied.push(key);
        }
      }
      for (const snap of metaOnly.values()) this.writeSettingsMeta(snap);
      for (const key of clearConflicts)
        this.sql.query('DELETE FROM settings WHERE key=?').run(SETTINGS_CONFLICT_PREFIX + key);
      for (const [key, conflict] of newConflicts) {
        this.sql.setSetting(SETTINGS_CONFLICT_PREFIX + key, conflict);
        conflicts.push(...presentSettingsGroup(conflict, conflict.local));
      }
    });
    return { applied, conflicts, skipped, rejected };
  }

  listSettingsConflicts(): SettingsConflict[] {
    const rows = this.sql
      .query("SELECT key,value FROM settings WHERE key GLOB 'settingsSyncConflict:*' ORDER BY key")
      .all() as SettingsValueRow[];
    const current = this.readCurrentStudySettings();
    const metaMap = this.readSettingsMetaMap();
    const list: SettingsConflict[] = [];
    for (const row of rows) {
      try {
        const item = JSON.parse(String(row.value)) as SettingGroup;
        if (!item || !isSyncSettingKey(item.key) || !item.remote) continue;
        const localValue = readStudySetting(current, item.key),
          localHash = settingsHash(localValue);
        const meta = metaMap.get(item.key);
        const local: SettingsSnapshot = {
          key: item.key,
          value: localValue,
          updatedAt: meta?.updatedAt ?? item.local?.updatedAt ?? 0,
          deviceId: meta?.deviceId || item.local?.deviceId || '',
          valueHash: localHash,
          ancestors: meta?.ancestors ?? item.local?.ancestors ?? [],
        };
        list.push(...presentSettingsGroup(item, local));
      } catch {
        // 单条损坏冲突设置跳过，保留其余冲突列表
      }
    }
    return [...list, ...this.decks.list()];
  }

  resolveSettingsConflict(
    key: string,
    choice: 'local' | 'remote',
    now = Date.now(),
    deviceId?: string,
    selected?: SettingsSnapshot,
  ): SettingsSnapshot {
    if (key.startsWith('deckChoice:')) return this.decks.resolve(key, choice, now, deviceId);
    if (key.startsWith('settingChoice:')) {
      return this.sql.transaction(() => {
        const item = this.listSettingsConflicts().find(entry => entry.choiceKey === key);
        if (!item) throw Error(t('设置冲突已变化，请核对新值后再选择。'));
        return this.resolveSettingsConflict(item.key, choice, now, deviceId, item.remote);
      });
    }
    if (!isSyncSettingKey(key) || (choice !== 'local' && choice !== 'remote')) throw Error(t('无效的设置冲突选择。'));
    return this.sql.transaction(() => {
      const conflictKey = SETTINGS_CONFLICT_PREFIX + key;
      const stored = this.sql.getSetting(conflictKey) as SettingGroup | null;
      if (!stored || !stored.remote) throw Error(t('设置冲突不存在或已解决。'));
      const { remote, versions } = selectedSettingBranch(stored, selected);
      const current = this.readCurrentStudySettings();
      const metaMap = this.readSettingsMetaMap();
      const dev = this.localSettingsDeviceId(deviceId);
      const localValue = readStudySetting(current, key),
        localHash = settingsHash(localValue);
      const meta = metaMap.get(key);
      const localSnap: SettingsSnapshot = {
        key,
        value: localValue,
        updatedAt: meta?.updatedAt ?? stored.local?.updatedAt ?? 0,
        deviceId: meta?.deviceId || stored.local?.deviceId || dev,
        valueHash: localHash,
        ancestors: meta?.ancestors ?? stored.local?.ancestors ?? [],
      };
      const chosenValue = choice === 'local' ? localValue : remote.value;
      const next: StudySettings = normalizeSettings({ ...current, [key]: chosenValue });
      let clearedWeights = false;
      if (!isCompatibleFsrsPair(next.fsrsVersion, next.fsrsWeights)) {
        if (key === 'fsrsVersion') {
          next.fsrsWeights = [];
          clearedWeights = true;
        } else {
          throw Error(t('FSRS 参数长度与当前 FSRS 模型不匹配，请先处理 FSRS 模型冲突。'));
        }
      }
      const validated = normalizeSettings(next);
      const finalValue = readStudySetting(validated, key);
      const resolvedAt = Math.max(Math.floor(now), localSnap.updatedAt + 1, ...versions.map(v => v.updatedAt + 1));
      const resolved: SettingsSnapshot = {
        key,
        value: finalValue,
        updatedAt: resolvedAt,
        deviceId: dev,
        valueHash: settingsHash(finalValue),
        ancestors: mergeAncestors(
          [settingVersionId(localSnap), ...versions.map(settingVersionId)],
          localSnap.ancestors,
          ...versions.map(v => v.ancestors),
        ),
      };
      this.sql.setSetting('studySettings', validated);
      if (key === 'fsrsVersion') this.decks.assertCompatibleWeights();
      this.writeSettingsMeta(resolved);
      this.sql.query('DELETE FROM settings WHERE key=?').run(conflictKey);
      if (clearedWeights) {
        const wMeta = metaMap.get('fsrsWeights');
        const wAncestors = wMeta ? mergeAncestors([settingVersionId(wMeta)], wMeta.ancestors) : [];
        this.writeSettingsMeta({
          key: 'fsrsWeights',
          updatedAt: Math.max(resolvedAt, (wMeta?.updatedAt ?? 0) + 1),
          deviceId: dev,
          valueHash: settingsHash([]),
          ancestors: wAncestors,
        });
      }
      return resolved;
    });
  }
}
