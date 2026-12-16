/** 迁移阅读推送、搁置和工作流程相关字段。 */
import type { Repository } from '../database';
import { inHistory } from './schema-location';

type LegacyId = string | number;
type LegacyDeckConfig = { id: LegacyId; lapse?: { leechFails?: number; leechAction?: number } };
type LegacyAnkiSource = {
  objects?: { deckConfigs: LegacyDeckConfig[]; decks?: { id: LegacyId; conf?: LegacyId }[] };
};
type LegacyOverrides = { enableShortTerm?: unknown; leechThreshold?: number; leechAction?: 'tag' | 'suspend' };

export function migrateWorkflow(repository: Repository) {
  const db = repository.db,
    now = Date.now(),
    reviewLog = inHistory(repository, 'review_log');
  if (
    !repository
      .query('PRAGMA table_info(nodes)')
      .all()
      .some(row => row.name === 'push_ready')
  )
    db.exec('ALTER TABLE nodes ADD COLUMN push_ready INTEGER NOT NULL DEFAULT 0');
  db.exec(`UPDATE nodes SET push_ready=CASE WHEN trim(content)!='' OR trim(answer)!='' THEN 1 ELSE 0 END;
 CREATE INDEX IF NOT EXISTS nodes_push_ready ON nodes(kind,deleted_at,push_ready,folder_id);
 CREATE TABLE IF NOT EXISTS node_tags(node_id TEXT NOT NULL REFERENCES nodes(id),tag TEXT NOT NULL,PRIMARY KEY(node_id,tag));
 ${reviewLog ? '' : 'CREATE INDEX IF NOT EXISTS review_log_time ON review_log(reviewed_at,node_id) WHERE undone_at IS NULL;'}
 INSERT OR IGNORE INTO node_tags SELECT n.id,j.value FROM nodes n,json_each(n.metadata,'$.anki.tags') j WHERE j.type='text';
 INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) SELECT n.id,${now},CASE WHEN r.enabled=0 THEN 1 ELSE 0 END
 FROM nodes n JOIN review_cards r ON r.node_id=n.id WHERE n.kind='cloze' AND n.deleted_at IS NULL;
 PRAGMA user_version=6;`);

  const settings = repository.getSetting('studySettings');
  if (settings && typeof settings === 'object' && 'enableShortTerm' in settings) {
    const next = { ...settings };
    delete next.enableShortTerm;
    repository.setSetting('studySettings', next);
  }
  const imported = new Map<string, LegacyDeckConfig | undefined>();
  for (const source of repository.query('SELECT details FROM anki_sources').all()) {
    const { objects }: LegacyAnkiSource = JSON.parse(String(source.details));
    if (!objects) continue;
    const configs = new Map(objects.deckConfigs.map(config => [String(config.id), config]));
    for (const deck of objects.decks || []) imported.set('810' + deck.id, configs.get(String(deck.conf)));
  }
  for (const row of repository.query('SELECT folder_id,overrides FROM deck_settings').all()) {
    const config: LegacyOverrides = JSON.parse(String(row.overrides)),
      anki = imported.get(String(row.folder_id));
    delete config.enableShortTerm;
    if (anki) {
      config.leechThreshold = anki.lapse?.leechFails ?? 8;
      config.leechAction = anki.lapse?.leechAction === 1 ? 'tag' : 'suspend';
    }
    repository
      .query('UPDATE deck_settings SET overrides=? WHERE folder_id=?')
      .run(JSON.stringify(config), row.folder_id);
  }
}
