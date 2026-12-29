/** 管理设置元数据、版本链和跨设备设置冲突。 */
import { callRustDomain } from '../../core/rust-core';
import { t } from '../../core/i18n';
import { randomBytes } from 'node:crypto';
import { isRetiredSetting } from '../../settings/legacy';
import { DEFAULT_SETTINGS, normalizeSettings, type StudySettings } from '../../settings';
import {
  GLOBAL_SETTINGS_KEY,
  SETTINGS_CONFLICT_PREFIX,
  presentSettingsGroup,
  remainingSettingGroup,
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
import {
  wholeSnapshotCandidate,
  type WholeExportSnapshot,
  type WholeMetaEntry,
  type WholeReceivePlan,
} from '../../settings/sync';

type VersionRow = {
  missingMeta: boolean;
  prior: ReturnType<typeof settingBranches>;
  local: SettingsSnapshot;
  remote: SettingsSnapshot;
};

type VersionDecision = { baseline?: SettingsSnapshot } & (
  | { action: 'skip' | 'identical' | 'fastForward' }
  | { action: 'meta'; snapshot: SettingsSnapshot; remaining: SettingGroup | null }
  | { action: 'conflict'; group: SettingGroup }
);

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

type SettingsExportPlan = {
  snapshots: SettingsSnapshot[];
  metaWrites: SettingsSnapshot[];
  deviceIdToPersist: string | null;
};

type SettingsResolvePlan = {
  resolved: SettingsSnapshot;
  settings: StudySettings;
  deviceIdToPersist: string | null;
  weightsMeta: SettingsSnapshot | null;
  assertCompatibleWeights: boolean;
  metaWrites?: SettingsSnapshot[] | null;
};

const SETTINGS_SYNC_ERROR_KEYS = [
  '设置冲突已变化，请核对新值后再选择。',
  '无效的设置冲突选择。',
  '设置冲突不存在或已解决。',
  'FSRS 参数长度与当前 FSRS 模型不匹配，请先处理 FSRS 模型冲突。',
] as const;

function settingSyncError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const key = SETTINGS_SYNC_ERROR_KEYS.find(entry => message.includes(entry));
  if (key) return Error(t(key));
  if (message.includes('Invalid setting selection')) return Error('Invalid setting selection');
  return error instanceof Error ? error : Error(message);
}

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

  private settingsMetaList(): WholeMetaEntry[] {
    return [...this.readSettingsMetaMap()].map(([key, meta]) => ({ key, ...meta }));
  }

  private syncedSettingValues(current: StudySettings): StudySettings {
    return current;
  }

  private conflictRows(): Array<{ key: string; value: string }> {
    const rows = this.sql
      .query("SELECT key,value FROM settings WHERE key GLOB 'settingsSyncConflict:*' ORDER BY key")
      .all() as SettingsValueRow[];
    return rows.map(row => ({ key: String(row.key), value: String(row.value) }));
  }

  private storedDeviceId(): string {
    const existing = this.sql.getSetting('settingsLocalDeviceId');
    return existing === null || existing === undefined ? '' : String(existing);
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
      reconcileWholeConflict(this.sql, nextNorm, this.settingsMetaList());
    };
    if (this.sql.db.isTransaction) write();
    else this.sql.transaction(write);
    return changedKeys;
  }

  /** 仅作整套候选预览，不补写身份或版本，不把旧增量包当成完整设置。 */
  readGlobalSnapshot(deviceId: string) {
    return this.sql.transaction(() =>
      callRustDomain<WholeExportSnapshot>('planSettingExport', {
        complete: true,
        preferredDeviceId: deviceId,
        settings: this.readCurrentStudySettings(),
        meta: this.settingsMetaList(),
      }),
    );
  }

  exportSyncedSettings(deviceId?: string): SettingsSnapshot[] {
    const current = this.readCurrentStudySettings();
    const plan = callRustDomain<SettingsExportPlan>('planSettingExport', {
      preferredDeviceId: deviceId ?? null,
      existingDeviceId: this.storedDeviceId(),
      settings: this.syncedSettingValues(current),
      meta: this.settingsMetaList(),
    });
    if (plan.deviceIdToPersist) this.sql.setSetting('settingsLocalDeviceId', plan.deviceIdToPersist);
    if (plan.metaWrites.length) {
      this.sql.transaction(() => {
        for (const snap of plan.metaWrites) this.writeSettingsMeta(snap);
      });
    }
    return plan.snapshots;
  }

  /** 整套 43 键快照交换；兼容传入单个快照对象或仅含该对象的数组。 */
  receiveGlobalSnapshot(snapshot: unknown, peer = '', deviceId?: string): SettingsReceiveResult {
    return this.sql.transaction(() => {
      const current = this.readCurrentStudySettings();
      const conflictKey = SETTINGS_CONFLICT_PREFIX + GLOBAL_SETTINGS_KEY;
      const plan = callRustDomain<WholeReceivePlan>('planSettingVersions', {
        whole: snapshot,
        peer,
        now: Date.now(),
        preferredDeviceId: deviceId ?? null,
        existingDeviceId: this.storedDeviceId(),
        settings: current,
        meta: this.settingsMetaList(),
        wholeConflict: this.sql.getSetting(conflictKey) ?? null,
      });
      if (plan.deviceIdToPersist) this.sql.setSetting('settingsLocalDeviceId', plan.deviceIdToPersist);
      if (plan.settings) this.sql.setSetting('studySettings', plan.settings);
      if (plan.assertCompatibleWeights) this.decks.assertCompatibleWeights();
      for (const snap of plan.metaWrites ?? []) this.writeSettingsMeta(snap);
      if (plan.conflictAction === 'write' && plan.conflictGroup) this.sql.setSetting(conflictKey, plan.conflictGroup);
      else if (plan.conflictAction === 'delete') this.sql.query('DELETE FROM settings WHERE key=?').run(conflictKey);
      return {
        applied: plan.applied ?? [],
        conflicts: plan.conflicts ?? [],
        skipped: plan.skipped ?? 0,
        rejected: plan.rejected ?? 0,
      };
    });
  }

  receiveSyncedSettings(incoming: unknown[], peer = '', deviceId?: string): SettingsReceiveResult {
    const candidate = wholeSnapshotCandidate(incoming);
    if (candidate) return this.receiveGlobalSnapshot(candidate, peer, deviceId);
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

      const rows: VersionRow[] = [];
      for (const remote of validByKey.values()) {
        const key = remote.key;
        if (!isSyncSettingKey(key)) continue;
        const localValue = readStudySetting(current, key);
        const localHash = settingsHash(localValue);
        const prior = settingBranches(this.sql.getSetting(SETTINGS_CONFLICT_PREFIX + key) as SettingGroup | null);
        const meta = metaMap.get(key);
        const localSnap: SettingsSnapshot = {
          key,
          value: localValue,
          updatedAt: meta?.updatedAt ?? 1,
          deviceId: meta?.deviceId || dev,
          valueHash: localHash,
          ancestors: meta?.ancestors ?? [],
        };
        rows.push({ missingMeta: !meta, prior, local: localSnap, remote });
      }

      const plans = rows.length ? callRustDomain<VersionDecision[]>('planSettingVersions', { rows, peer, now }) : [];
      if (plans.length !== rows.length) throw Error(t('同步设置批次无效。'));
      for (const [index, plan] of plans.entries()) {
        const { remote } = rows[index];
        const key = remote.key;
        if (!isSyncSettingKey(key)) throw Error(t('同步设置批次无效。'));
        if (plan.baseline) baselineToPersist.push(plan.baseline);
        switch (plan.action) {
          case 'skip':
            skipped++;
            break;
          case 'identical':
            clearConflicts.add(key);
            skipped++;
            break;
          case 'fastForward':
            fastForward.set(key, remote);
            clearConflicts.add(key);
            break;
          case 'meta':
            metaOnly.set(key, plan.snapshot);
            if (plan.remaining) this.sql.setSetting(SETTINGS_CONFLICT_PREFIX + key, plan.remaining);
            else clearConflicts.add(key);
            skipped++;
            break;
          case 'conflict':
            newConflicts.set(key, plan.group);
            break;
          default:
            throw Error(t('同步设置批次无效。'));
        }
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
    const current = this.readCurrentStudySettings();
    const list = callRustDomain<SettingsConflict[]>('planSettingConflicts', {
      rows: this.conflictRows(),
      settings: this.syncedSettingValues(current),
      meta: this.settingsMetaList(),
    });
    return [...list, ...this.decks.list()];
  }

  resolveSettingsConflict(
    key: string,
    choice: 'local' | 'remote',
    now = Date.now(),
    deviceId?: string,
  ): SettingsSnapshot {
    if (key.startsWith('deckChoice:')) return this.decks.resolve(key, choice, now, deviceId);
    return this.sql.transaction(() => {
      const current = this.readCurrentStudySettings();
      let plan: SettingsResolvePlan;
      try {
        plan = callRustDomain<SettingsResolvePlan>('planSettingResolve', {
          key,
          choice,
          now: Math.floor(now),
          preferredDeviceId: deviceId ?? null,
          existingDeviceId: this.storedDeviceId(),
          settings: current,
          meta: this.settingsMetaList(),
          rows: this.conflictRows(),
        });
      } catch (error) {
        throw settingSyncError(error);
      }
      if (plan.deviceIdToPersist) this.sql.setSetting('settingsLocalDeviceId', plan.deviceIdToPersist);
      this.sql.setSetting('studySettings', plan.settings);
      if (plan.assertCompatibleWeights) this.decks.assertCompatibleWeights();
      if (Array.isArray(plan.metaWrites)) {
        for (const snap of plan.metaWrites) this.writeSettingsMeta(snap);
      } else this.writeSettingsMeta(plan.resolved);
      this.sql.query('DELETE FROM settings WHERE key=?').run(SETTINGS_CONFLICT_PREFIX + plan.resolved.key);
      if (plan.weightsMeta) this.writeSettingsMeta(plan.weightsMeta);
      return plan.resolved;
    });
  }
}

function reconcileWholeConflict(sql: SqlCore, settings: StudySettings, meta: WholeMetaEntry[]): void {
  const key = SETTINGS_CONFLICT_PREFIX + GLOBAL_SETTINGS_KEY;
  const conflict = sql.getSetting(key);
  if (!conflict) return;
  const reconciled = callRustDomain<{ group: SettingGroup | null }>('planSettingVersions', {
    wholeReconcile: { group: conflict, settings, meta },
  });
  if (reconciled.group) sql.setSetting(key, reconciled.group);
  else sql.query('DELETE FROM settings WHERE key=?').run(key);
}
