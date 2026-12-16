/** 普通导入的全局学习参数。历史、单卡排程和设备偏好独立保存。 */
import { DatabaseSync } from 'node:sqlite';
import { t } from '../../core/i18n';
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  normalizeReviewOverrides,
  isCompatibleFsrsPair,
  SYNC_SETTING_KEYS,
  type StudySettings,
} from '../../core/settings';
import type { Repository } from '../database';

const keys: readonly (keyof StudySettings)[] = [
  ...SYNC_SETTING_KEYS,
  'showHardRating',
  'showEasyRating',
  'buryNew',
  'buryReview',
  'buryLearning',
];

function sourceFields(source: DatabaseSync): Partial<StudySettings> {
  const row = source.prepare("SELECT value FROM settings WHERE key='studySettings'").get();
  if (!row) return {};
  const stored = JSON.parse(String(row.value));
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw Error(t('牌组复习设置无效。'));
  return Object.fromEntries(keys.filter(key => Object.hasOwn(stored, key)).map(key => [key, stored[key]]));
}

function checked(settings: Partial<StudySettings>): StudySettings {
  const result = normalizeSettings(settings);
  if (!isCompatibleFsrsPair(result.fsrsVersion, result.fsrsWeights)) throw Error(t('FSRS 参数无效。'));
  return result;
}

// 合并方持有源快照和目标事务。只选实际提供的键，避免默认值冲掉接收端配置。
export function adoptStudyParameters(source: DatabaseSync, target: Repository): void {
  const fields = sourceFields(source);
  if (!Object.keys(fields).length) return;
  const previous = normalizeSettings(target.getSetting('studySettings'));
  const next = checked({ ...previous, ...fields });
  target.setSetting('studySettings', next);
  target.recordSyncedSettingChanges(previous, next);
}

function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}

// 在合并提交或新库登记之前检查最终继承的模型，防止载入调度器时才发现参数错配。
export function validateImportedDecks(db: DatabaseSync): void {
  if (!hasTable(db, 'deck_settings') || !hasTable(db, 'review_decks')) return;
  const global = checked(sourceFields(db));
  const decks = new Map<string, { parent: string | null; fields: ReturnType<typeof normalizeReviewOverrides> }>();
  for (const row of db
    .prepare(`SELECT d.id,d.parent_id,s.overrides FROM review_decks d
     LEFT JOIN deck_settings s ON s.folder_id=d.id WHERE d.deleted_at IS NULL`)
    .iterate()) {
    decks.set(String(row.id), {
      parent: row.parent_id ? String(row.parent_id) : null,
      fields: row.overrides == null ? null : normalizeReviewOverrides(JSON.parse(String(row.overrides))),
    });
  }
  const models = new Map<string, StudySettings['fsrsVersion']>();
  for (const id of decks.keys()) {
    let cursor: string | null = id;
    const chain = new Set<string>();
    while (cursor && decks.has(cursor) && !models.has(cursor)) {
      if (chain.has(cursor)) throw Error(t('牌组目录包含循环。'));
      chain.add(cursor);
      cursor = decks.get(cursor)!.parent;
    }
    let version = (cursor && models.get(cursor)) || global.fsrsVersion;
    for (const key of [...chain].reverse()) {
      const fields = decks.get(key)!.fields;
      version = fields?.fsrsVersion ?? version;
      if (fields?.fsrsWeights && !isCompatibleFsrsPair(version, fields.fsrsWeights)) throw Error(t('FSRS 参数无效。'));
      models.set(key, version);
    }
  }
}

// 仅操作普通导入的新库副本，不修改导入包或灾备快照。
export function setNewLibraryParameters(file: string, adopt: boolean): void {
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare("SELECT value FROM settings WHERE key='studySettings'").get();
    const stored = row ? JSON.parse(String(row.value)) : {};
    const settings = checked({
      ...stored,
      ...Object.fromEntries(keys.map(key => [key, DEFAULT_SETTINGS[key]])),
      ...(adopt ? sourceFields(db) : {}),
      rescheduleOnChange: DEFAULT_SETTINGS.rescheduleOnChange,
      todayExtraDay: 0,
      todayExtraNew: 0,
      todayExtraReview: 0,
    });
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('studySettings',?)").run(JSON.stringify(settings));
    if (adopt) validateImportedDecks(db);
    else clearParameterTables(db);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function clearParameterTables(db: DatabaseSync) {
  if (hasTable(db, 'deck_settings')) db.exec('DELETE FROM deck_settings');
  if (hasTable(db, 'settings_meta')) db.exec('DELETE FROM settings_meta');
  db.exec("DELETE FROM settings WHERE key GLOB 'settingsSyncConflict:*'");
}

// 仅在打包前的独立副本中移除参数。不能写默认值，否则合库会把默认值当作来源显式提供的设置。
export function omitPackageParameters(file: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE');
    const row = db.prepare("SELECT value FROM settings WHERE key='studySettings'").get();
    if (row) {
      const stored = JSON.parse(String(row.value));
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw Error(t('牌组复习设置无效。'));
      for (const key of [...keys, 'rescheduleOnChange', 'todayExtraDay', 'todayExtraNew', 'todayExtraReview'])
        delete stored[key];
      db.prepare("UPDATE settings SET value=? WHERE key='studySettings'").run(JSON.stringify(stored));
    }
    clearParameterTables(db);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

// 选卡只携带全局学习参数和实际引用的牌组继承链，不能带走无关牌组或设备设置。
export function copySelectedParameters(source: Repository, target: Repository, decks: Set<string>): void {
  const fields = sourceFields(source.db);
  if (Object.keys(fields).length) target.setSetting('studySettings', fields);
  if (source.getSetting('dailyLimitValuesV1')) target.setSetting('dailyLimitValuesV1', true);
  const read = source.query('SELECT overrides,updated_at FROM deck_settings WHERE folder_id=?');
  const write = target.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)');
  for (const id of decks) {
    const row = read.get(id);
    if (row) write.run(id, row.overrides, row.updated_at);
  }
}
