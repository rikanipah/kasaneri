/** 牌组设置同步薄壳：读取本库状态单批交给共享 Rust 计划，再应用返回写入。 */
import { callRustDomain } from '../../core/rust-core';
import { t } from '../../core/i18n';
import type {
  Repository,
  SettingsConflict,
  SettingsReceiveResult,
  SettingsSnapshot,
} from '../../core/model';

const META = 'deckSyncMeta:';
const WAIT = 'deckSyncConflict:';
const RESET = 'deckSyncReset:';
const KEY = 'deckOverrides:';
const DECKS_SQL = `SELECT d.id,d.parent_id,d.title,s.folder_id AS setting_id,s.overrides AS overrides
FROM review_decks d LEFT JOIN deck_settings s ON s.folder_id=d.id
WHERE d.deleted_at IS NULL ORDER BY d.id`;
const GLOB_SQL = 'SELECT key,value FROM settings WHERE key GLOB ?';
const DECK_WRITE_SQL = `INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)
ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides,updated_at=excluded.updated_at`;
const ERROR_KEYS = [
  '牌组设置冲突分支过多，无法一次裁决。',
  '牌组复习设置无效。',
  '同步设置批次无效。',
  '牌组目录包含循环。',
  'FSRS 参数无效。',
  '设置冲突不存在或已解决。',
  '牌组设置冲突无法安全裁决，请稍后重试。',
  '学习步骤无效。',
  'FSRS 模型无效。',
  'FSRS 模型版本无效。',
  '难记卡片处理方式无效。',
  '搁置设置无效。',
  '学习步骤设置无效。',
  '无效请求。',
] as const;

type DeckSyncDeckRow = {
  id: unknown;
  parent_id: unknown;
  title: unknown;
  setting_id: unknown;
  overrides: unknown;
};
type DeckSyncSettingRow = { key: unknown; value: unknown };
type DeckSyncDeck = { id: string; parentId: string | null; title: string | null; overrides: string | null };
type DeckSyncSetting = { key: string; value: string };
type DeckSyncState = {
  ascendingTodoPriority: boolean;
  decks: DeckSyncDeck[];
  meta: DeckSyncSetting[];
  resets: DeckSyncSetting[];
  conflicts: DeckSyncSetting[];
  existingDeviceId: string;
  fsrsVersion: string;
  now: number;
};
type DeckSyncWrites = {
  metaWrites: SettingsSnapshot[];
  resetDeletes: string[];
  deckWrites: Array<{ id: string; value: unknown; updatedAt: number }>;
  conflictWrites: Array<{ key: string; value: SettingsConflict }>;
  conflictDeletes: string[];
  deviceIdToPersist: string | null;
};
type SnapshotsPlan = DeckSyncWrites & { snapshots: SettingsSnapshot[] };
type ReceivePlan = DeckSyncWrites & {
  applied: string[];
  conflicts: SettingsConflict[];
  skipped: number;
  rejected: number;
};
type ListPlan = DeckSyncWrites & { conflicts: SettingsConflict[] };
type ResolvePlan = DeckSyncWrites & { resolved: SettingsSnapshot };

function deckSyncError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  const key = ERROR_KEYS.find(entry => message.includes(entry));
  if (key) return Error(t(key));
  const range = /设置数值超出范围：(.+)$/u.exec(message);
  if (range) return Error(t('设置数值超出范围：{0}', range[1]));
  return error instanceof Error ? error : Error(message);
}

export class DeckSettingsSync {
  constructor(private readonly db: Repository) {}

  /** 只覆盖权重的牌组沿父链查生效模型。父级切换和取消覆盖也须检查其后代。 */
  assertCompatibleWeights() {
    if (!this.db.ascendingTodoPriority) return;
    const state = this.state(Date.now());
    this.call<null>('planDeckSyncAssertWeights', { decks: state.decks, fsrsVersion: state.fsrsVersion });
  }

  snapshots(deviceId?: string): SettingsSnapshot[] {
    if (!this.db.ascendingTodoPriority) return [];
    return this.db.transaction(() => {
      const state = this.state(Date.now());
      const plan = this.call<SnapshotsPlan>('planDeckSyncExport', {
        ...state,
        preferredDeviceId: deviceId ?? null,
      });
      this.apply(plan);
      return plan.snapshots;
    });
  }

  receive(items: unknown[], peer = '', deviceId?: string): SettingsReceiveResult {
    return this.db.transaction(() => {
      const state = this.state(Date.now());
      const plan = this.call<ReceivePlan>('planDeckSyncReceive', {
        ...state,
        items,
        peer,
        preferredDeviceId: deviceId ?? null,
      });
      this.apply(plan);
      return { applied: plan.applied, conflicts: plan.conflicts, skipped: plan.skipped, rejected: plan.rejected };
    });
  }

  list(): SettingsConflict[] {
    if (!this.db.ascendingTodoPriority) return [];
    return this.db.transaction(() => {
      const state = this.state(Date.now());
      const plan = this.call<ListPlan>('planDeckSyncList', state);
      this.apply(plan);
      return plan.conflicts;
    });
  }

  resolve(key: string, choice: 'local' | 'remote', now: number, deviceId?: string): SettingsSnapshot {
    return this.db.transaction(() => {
      const state = this.state(Date.now());
      const plan = this.call<ResolvePlan>('planDeckSyncResolve', {
        ...state,
        key,
        choice,
        resolveNow: now,
        preferredDeviceId: deviceId ?? null,
      });
      this.apply(plan);
      return plan.resolved;
    });
  }

  private call<T>(op: string, args: object): T {
    try {
      return callRustDomain<T>(op, args);
    } catch (error) {
      throw deckSyncError(error);
    }
  }

  private state(now: number): DeckSyncState {
    const decks = (this.db.query(DECKS_SQL).all() as DeckSyncDeckRow[]).map(row => ({
      id: String(row.id),
      parentId: row.parent_id === null || row.parent_id === undefined ? null : String(row.parent_id),
      title: row.title === null || row.title === undefined ? null : String(row.title),
      overrides: row.setting_id === null || row.setting_id === undefined ? null : String(row.overrides),
    }));
    const rows = (pattern: string): DeckSyncSetting[] =>
      (this.db.query(GLOB_SQL).all(pattern) as DeckSyncSettingRow[]).map(row => ({
        key: String(row.key),
        value: String(row.value),
      }));
    const stored = this.db.getSetting('settingsLocalDeviceId');
    const settings = this.db.getSetting('studySettings') as { fsrsVersion?: unknown } | null;
    const rawVersion =
      settings && typeof settings === 'object' && !Array.isArray(settings) ? settings.fsrsVersion : undefined;
    return {
      ascendingTodoPriority: this.db.ascendingTodoPriority,
      decks,
      meta: rows(META + '*'),
      resets: rows(RESET + '*'),
      conflicts: rows(WAIT + '*'),
      existingDeviceId: stored ? String(stored) : '',
      fsrsVersion: rawVersion == null ? 'FSRS-6' : typeof rawVersion === 'string' ? rawVersion : String(rawVersion),
      now,
    };
  }

  private apply(plan: DeckSyncWrites): void {
    const db = this.db;
    if (plan.deviceIdToPersist) db.setSetting('settingsLocalDeviceId', plan.deviceIdToPersist);
    for (const snap of plan.metaWrites) db.setSetting(META + snap.key.slice(KEY.length), snap);
    for (const id of plan.resetDeletes) db.query('DELETE FROM settings WHERE key=?').run(RESET + id);
    for (const write of plan.deckWrites) {
      if (write.value === null) db.query('DELETE FROM deck_settings WHERE folder_id=?').run(write.id);
      else db.query(DECK_WRITE_SQL).run(write.id, JSON.stringify(write.value), write.updatedAt);
    }
    for (const write of plan.conflictWrites) db.setSetting(write.key, write.value);
    for (const key of plan.conflictDeletes) db.query('DELETE FROM settings WHERE key=?').run(key);
  }
}
