/** 三个区共用批次名。来源的全局参数只在映射后的来源根目录生效。 */
import { t } from '../../core/i18n';
import { normalizeReviewOverrides, normalizeSettings } from '../../core/settings';
import type { Repository } from '../database';
import { sourceFields } from './import-parameters';

export function nextBatchTitle(db: Pick<Repository, 'query'>) {
  const names =
    db.query(`SELECT title FROM nodes WHERE parent_id='folder:unfiled' AND kind='folder' AND deleted_at IS NULL
 UNION ALL SELECT title FROM review_decks WHERE parent_id='review-deck:default' AND deleted_at IS NULL
 UNION ALL SELECT title FROM system_folders WHERE parent_id='system-folder:default' AND deleted_at IS NULL`);
  const used = new Set<string>();
  for (const row of names.iterate()) used.add(String(row.title));
  const name = t('导入');
  let i = 1;
  while (used.has(name + '(' + i + ')')) i++;
  return name + '(' + i + ')';
}

export function bindBatchParameters(
  db: Pick<Repository, 'getSetting' | 'setSetting' | 'query' | 'recordSyncedSettingChanges'>,
) {
  return (source: Parameters<typeof sourceFields>[0], adopt: boolean, container: string) => {
    const fields = adopt ? sourceFields(source) : {};
    const previous = normalizeSettings(db.getSetting('studySettings'));
    const laterFolders = { ...previous.laterFolders };
    const base = { threshold: fields.laterThreshold, action: fields.laterAction };
    if (previous.laterFolders['folder:unfiled'])
      laterFolders[container] = { threshold: previous.laterThreshold, action: previous.laterAction };
    const review = normalizeReviewOverrides(fields);
    const save = db.query(`INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)
 ON CONFLICT(folder_id) DO UPDATE SET overrides=json_patch(excluded.overrides,deck_settings.overrides)`);
    return {
      folder(old: string, id: string, root: boolean) {
        const rule = { ...(root ? base : {}), ...fields.laterFolders?.[old] };
        if (rule.threshold !== undefined || rule.action !== undefined) laterFolders[id] = rule;
      },
      deck(id: string) {
        if (review && Object.keys(review).length) save.run(id, JSON.stringify(review), Date.now());
      },
      finish() {
        if (Object.keys(laterFolders).length === Object.keys(previous.laterFolders).length) return;
        const next = normalizeSettings({ ...previous, laterFolders });
        db.setSetting('studySettings', next);
        db.recordSyncedSettingChanges(previous, next);
      },
    };
  };
}
