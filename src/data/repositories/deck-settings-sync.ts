/** 新布局按复习牌组同步显式覆盖。null 表示恢复继承，未配置过的牌组不广播空值。 */
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { t } from '../../core/i18n';
import {
  isReviewDeckId,
  type Repository,
  type SettingsConflict,
  type SettingsSnapshot,
  type SettingsReceiveResult,
} from '../../core/model';
import {
  DEFAULT_SETTINGS,
  isLegacyDeckSetting,
  normalizeReviewOverrides,
  isCompatibleFsrsPair,
  type ReviewSettings,
} from '../../core/settings';

const META = 'deckSyncMeta:';
const WAIT = 'deckSyncConflict:';
const RESET = 'deckSyncReset:';
const KEY = 'deckOverrides:';
const MAX_SETTINGS_ANCESTORS = 32;
const settingsHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// 牌组之间即使设备、时间和值相同仍有不同祖先，避免跨组误认快进。
const settingVersionId = (s: SettingsSnapshot) => settingsHash([s.key, s.deviceId, s.updatedAt, s.valueHash]);
const mergeAncestors = (...chains: string[][]) => [...new Set(chains.flat())].slice(0, MAX_SETTINGS_ANCESTORS);
const token = (local: SettingsSnapshot, remote: SettingsSnapshot) =>
  'deckChoice:' + settingsHash([local.key, settingVersionId(local), settingVersionId(remote)]);

function normalized(value: unknown) {
  const fields = normalizeReviewOverrides(value);
  if (
    !isDeepStrictEqual(fields, value) ||
    (fields?.fsrsWeights?.length &&
      !(fields.fsrsVersion
        ? isCompatibleFsrsPair(fields.fsrsVersion, fields.fsrsWeights)
        : isCompatibleFsrsPair('FSRS-6', fields.fsrsWeights) || isCompatibleFsrsPair('FSRS-7', fields.fsrsWeights)))
  )
    throw Error(t('牌组复习设置无效。'));
  return fields;
}

/** 仅兼容本机旧行。全局待办额度和搁置开关不属于牌组，传入快照仍须逐字段严格校验。 */
function storedOverrides(text: string, first: boolean) {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(t('牌组复习设置无效。'));
  const entries = Object.entries(value);
  const active = entries.filter(([key]) => !isLegacyDeckSetting(key));
  // 仅有废弃键的旧行没有可同步的覆盖，不把它解释为用户显式清空。
  if (first && entries.length && !active.length) return undefined;
  return normalized(Object.fromEntries(active));
}

function checked(raw: unknown): SettingsSnapshot {
  const snap = raw as SettingsSnapshot;
  if (
    !snap ||
    typeof snap.key !== 'string' ||
    !snap.key.startsWith(KEY) ||
    snap.key.length > 230 ||
    !isReviewDeckId(snap.key.slice(KEY.length)) ||
    !Number.isSafeInteger(snap.updatedAt) ||
    snap.updatedAt < 1 ||
    snap.updatedAt > Number.MAX_SAFE_INTEGER - 2 ||
    typeof snap.deviceId !== 'string' ||
    !snap.deviceId.trim() ||
    snap.deviceId.length > 128 ||
    !Array.isArray(snap.ancestors) ||
    snap.ancestors.length > MAX_SETTINGS_ANCESTORS ||
    snap.ancestors.some(item => typeof item !== 'string' || !/^[0-9a-f]{64}$/.test(item)) ||
    mergeAncestors(snap.ancestors).length !== snap.ancestors.length
  )
    throw Error(t('同步设置批次无效。'));
  const value = normalized(snap.value);
  if (settingsHash(value) !== snap.valueHash || snap.ancestors.includes(settingVersionId(snap)))
    throw Error(t('同步设置批次无效。'));
  const { key, updatedAt, deviceId, valueHash, ancestors } = snap;
  return { key, value, updatedAt, deviceId, valueHash, ancestors };
}

export class DeckSettingsSync {
  constructor(private readonly db: Repository) {}

  /** 只覆盖权重的牌组沿父链查生效模型。父级切换和取消覆盖也须检查其后代。 */
  assertCompatibleWeights() {
    if (!this.db.ascendingTodoPriority) return;
    const rows = this.db
      .query(`SELECT d.id,d.parent_id,s.overrides
      FROM review_decks d LEFT JOIN deck_settings s ON s.folder_id=d.id WHERE d.deleted_at IS NULL`)
      .all();
    const settings = this.db.getSetting('studySettings') as Partial<ReviewSettings> | null;
    const decks = new Map(
      rows.map(
        row =>
          [
            String(row.id),
            {
              parentId: row.parent_id ? String(row.parent_id) : null,
              overrides: row.overrides ? normalizeReviewOverrides(JSON.parse(String(row.overrides))) : null,
            },
          ] as const,
      ),
    );
    for (const [id, { overrides }] of decks) {
      if (!overrides?.fsrsWeights?.length) continue;
      const seen = new Set<string>();
      let cursor: string | null = id;
      let version = settings?.fsrsVersion ?? DEFAULT_SETTINGS.fsrsVersion;
      while (cursor) {
        if (seen.has(cursor)) throw Error(t('牌组目录包含循环。'));
        seen.add(cursor);
        const current = decks.get(cursor);
        if (current?.overrides?.fsrsVersion) {
          version = current.overrides.fsrsVersion;
          break;
        }
        cursor = current?.parentId ?? null;
      }
      if (!isCompatibleFsrsPair(version, overrides.fsrsWeights)) throw Error(t('FSRS 参数无效。'));
    }
  }

  private live(id: string) {
    return (
      this.db.ascendingTodoPriority &&
      isReviewDeckId(id) &&
      !!this.db.query('SELECT 1 FROM review_decks WHERE id=? AND deleted_at IS NULL').get(id)
    );
  }

  private save(snapshot: SettingsSnapshot, apply: boolean) {
    const id = snapshot.key.slice(KEY.length);
    if (apply) {
      if (snapshot.value === null) this.db.query('DELETE FROM deck_settings WHERE folder_id=?').run(id);
      else
        this.db
          .query(`INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)
        ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides,updated_at=excluded.updated_at`)
          .run(id, JSON.stringify(snapshot.value), snapshot.updatedAt);
    }
    this.db.setSetting(META + id, snapshot);
    this.db.query('DELETE FROM settings WHERE key=?').run(RESET + id);
  }

  private capture(id: string, deviceId?: string): SettingsSnapshot | null {
    const row = this.db.query('SELECT overrides FROM deck_settings WHERE folder_id=?').get(id);
    const raw = this.db.getSetting(META + id);
    const prev = raw === null ? null : checked(raw);
    if (prev && prev.key !== KEY + id) throw Error(t('牌组复习设置无效。'));
    if (!row && !prev && !this.db.getSetting(RESET + id)) return null;
    const value = row ? storedOverrides(String(row.overrides), !prev) : null;
    if (value === undefined) return null;
    const valueHash = settingsHash(value);
    if (prev?.valueHash === valueHash) return prev;
    const next: SettingsSnapshot = {
      key: KEY + id,
      value,
      valueHash,
      deviceId: this.db.localSettingsDeviceId(deviceId),
      updatedAt: Math.max(Date.now(), (prev?.updatedAt ?? 0) + 1),
      ancestors: prev ? mergeAncestors([settingVersionId(prev)], prev.ancestors) : [],
    };
    this.save(next, false);
    return next;
  }

  snapshots(deviceId?: string): SettingsSnapshot[] {
    if (!this.db.ascendingTodoPriority) return [];
    return this.db.transaction(() => {
      const decks = this.db
        .query(`SELECT id FROM review_decks WHERE deleted_at IS NULL AND
        (id IN (SELECT folder_id FROM deck_settings) OR EXISTS
        (SELECT 1 FROM settings WHERE key IN (?||review_decks.id,?||review_decks.id))) ORDER BY id`)
        .all(META, RESET);
      return decks.flatMap(({ id }) => {
        if (!isReviewDeckId(String(id))) return [];
        const snap = this.capture(String(id), deviceId);
        return snap ? [snap] : [];
      });
    });
  }

  private pending(id: string): SettingsConflict[] {
    const prefix = WAIT + settingsHash(id) + ':';
    return this.db
      .query('SELECT value FROM settings WHERE key GLOB ? ORDER BY key')
      .all(prefix + '*')
      .map(row => JSON.parse(String(row.value)) as SettingsConflict);
  }

  private address(remote: SettingsSnapshot) {
    return WAIT + settingsHash(remote.key.slice(KEY.length)) + ':' + settingsHash(settingVersionId(remote));
  }

  private forget(remote: SettingsSnapshot) {
    this.db.query('DELETE FROM settings WHERE key=?').run(this.address(remote));
  }

  receive(items: unknown[], peer = '', deviceId?: string): SettingsReceiveResult {
    if (!Array.isArray(items) || items.length > 256) throw Error(t('同步设置批次无效。'));
    const result: SettingsReceiveResult = { applied: [], conflicts: [], skipped: 0, rejected: 0 };
    const incoming = new Map<string, SettingsSnapshot>();
    for (const item of items) {
      let remote: SettingsSnapshot;
      try {
        remote = checked(item);
      } catch {
        result.rejected++;
        continue;
      }
      if (incoming.has(remote.key)) throw Error(t('同步设置批次无效。'));
      incoming.set(remote.key, remote);
    }
    return this.db.transaction(() => {
      for (const remote of incoming.values()) {
        const id = remote.key.slice(KEY.length);
        if (!this.live(id)) {
          result.skipped++;
          continue;
        }
        const local = this.capture(id, deviceId);
        const rid = settingVersionId(remote);
        if (!local) {
          this.save(remote, true);
          result.applied.push(remote.key);
          continue;
        }
        const lid = settingVersionId(local);
        if (local.ancestors.includes(rid) || lid === rid) {
          result.skipped++;
          continue;
        }
        const disputes = this.pending(id);
        if (disputes.some(item => item.remote.ancestors.includes(rid))) {
          result.skipped++;
          continue;
        }
        for (const item of disputes)
          if (remote.ancestors.includes(settingVersionId(item.remote))) this.forget(item.remote);
        if (remote.ancestors.includes(lid)) {
          this.save(remote, true);
          result.applied.push(remote.key);
          continue;
        }
        if (local.valueHash === remote.valueHash) {
          this.save(
            {
              ...local,
              ancestors: mergeAncestors([rid], local.ancestors, remote.ancestors).filter(ancestor => ancestor !== lid),
            },
            false,
          );
          this.forget(remote);
          result.skipped++;
          continue;
        }
        const prior = disputes.find(item => settingVersionId(item.remote) === rid);
        const conflict = {
          key: token(local, remote),
          local,
          remote,
          peer,
          detectedAt: prior?.detectedAt ?? Date.now(),
        };
        this.db.setSetting(this.address(remote), conflict);
        result.conflicts.push(conflict);
      }
      if (result.applied.length) this.assertCompatibleWeights();
      return result;
    });
  }

  list(): SettingsConflict[] {
    if (!this.db.ascendingTodoPriority) return [];
    return this.db.transaction(() => {
      const list: SettingsConflict[] = [];
      for (const row of this.db.query('SELECT value FROM settings WHERE key GLOB ?').all(WAIT + '*')) {
        const stored = JSON.parse(String(row.value)) as SettingsConflict;
        const remote = checked(stored.remote);
        const id = remote.key.slice(KEY.length);
        if (!this.live(id)) continue;
        const local = this.capture(id);
        if (
          !local ||
          local.ancestors.includes(settingVersionId(remote)) ||
          settingVersionId(local) === settingVersionId(remote)
        )
          continue;
        const deckTitle = String(this.db.query('SELECT title FROM review_decks WHERE id=?').get(id)?.title ?? id);
        list.push({ ...stored, local, remote, deckTitle, key: token(local, remote) });
      }
      return list;
    });
  }

  resolve(key: string, choice: 'local' | 'remote', now: number, deviceId?: string) {
    return this.db.transaction(() => {
      const conflict = this.list().find(item => item.key === key);
      if (!conflict || (choice !== 'local' && choice !== 'remote')) throw Error(t('设置冲突不存在或已解决。'));
      const { local, remote } = conflict;
      const next: SettingsSnapshot = {
        ...conflict[choice],
        deviceId: this.db.localSettingsDeviceId(deviceId),
        updatedAt: Math.max(now, local.updatedAt + 1, remote.updatedAt + 1),
        ancestors: mergeAncestors(
          [settingVersionId(local), settingVersionId(remote)],
          local.ancestors,
          remote.ancestors,
        ),
      };
      this.save(next, choice === 'remote');
      if (choice === 'remote') this.assertCompatibleWeights();
      this.forget(remote);
      return next;
    });
  }
}
