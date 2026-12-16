/** 学习子系统启动时的设置归一化与未登记卡片幂等补种事务。 */
import { legacyDisplayFields, DEFAULT_SETTINGS, normalizeSettings, type StudySettings } from '../../core/settings';
import type { Repository } from '../../core/model';

export function loadNormalizedStudySettings(repository: Repository): StudySettings {
  if (!repository.getSetting('dailyLimitValuesV1')) {
    repository.transaction(() => {
      for (const path of ['$.newPerDay', '$.reviewPerDay']) {
        repository
          .query(
            "UPDATE settings SET value=json_set(value,?,NULL) WHERE key='studySettings' AND json_extract(value,?)=0",
          )
          .run(path, path);
        repository
          .query(
            'UPDATE deck_settings SET overrides=json_set(overrides,?,NULL) WHERE json_valid(overrides) AND json_extract(overrides,?)=0 AND (?=0 OR folder_id IN (SELECT id FROM review_decks))',
          )
          .run(path, path, Number(repository.ascendingTodoPriority));
      }
      repository.setSetting('dailyLimitValuesV1', true);
    });
  }
  const stored = repository.getSetting('studySettings') as Partial<StudySettings> | null;
  const settings = normalizeSettings({
    ...DEFAULT_SETTINGS,
    ...(stored ?? {}),
    fontSize: Number(repository.getSetting('fontSize')) || DEFAULT_SETTINGS.fontSize,
    theme: (repository.getSetting('theme') as StudySettings['theme']) || DEFAULT_SETTINGS.theme,
  });

  if (stored && !('newPerDay' in stored) && settings.enableShortTerm === false) {
    settings.enableShortTerm = true;
    repository.setSetting('studySettings', settings);
  }
  if (!repository.ascendingTodoPriority) Object.assign(settings, legacyDisplayFields(stored));
  return settings;
}

export function seedMissingStudyCards(repository: Repository, registerCard: (id: string) => void): void {
  if (repository.getSetting('studySeededV3')) return;
  const missing = repository.db
    .prepare(
      `SELECT n.id FROM nodes n
       LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
       WHERE n.kind!='folder' AND n.deleted_at IS NULL AND((n.kind='cloze' AND r.node_id IS NULL)OR(n.kind!='cloze' AND s.node_id IS NULL))`,
    )
    .all() as Array<{ id: string }>;
  repository.transaction(() => {
    for (const row of missing) registerCard(String(row.id));
    repository.setSetting('studySeededV3', true);
  });
}
