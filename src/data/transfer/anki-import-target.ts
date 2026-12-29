/** 只在导入开始时绑定一次。附件、索引和记忆事件沿用当前事务，不向导入逻辑传递库连接。 */
import type { StatementSync } from 'node:sqlite';
import { normalizeSettings } from '../../core/settings';
import { appendSyncOp, recordMemoryEvent, type MemoryEdge } from '../../sync/op-reducers';
import { nextBlankTitle } from '../blank-title';
import type { Repository } from '../database';
import { ftsIndexSync } from '../fts-sync';
import { annotateAnkiTrainingContext } from './anki-training-context';
import { applyAnkiParameters } from './import-anki-parameters';
import { importAnkiRevlogs } from './import-anki-revlog';
import { importAsset } from './import-vault';

type ImportedMembership = MemoryEdge & {
  scope: 'review_deck' | 'review_deck_card';
  state: 'on';
};

function bindCommon(repository: Repository) {
  return {
    transaction: repository.transaction.bind(repository),
    dataDir: repository.dataDir,
    ascendingTodoPriority: repository.ascendingTodoPriority,
    blankTitle: () => nextBlankTitle(repository),
    media: (path: string, copied: Set<string>) => importAsset(repository, path, copied).id,
    getNode: (id: string) => repository.getNode(id),
    repairMedia: (id: string, revision: number, content: string, answer: string) => {
      repository.save({ id, revision, content, answer });
    },
    parameters: applyAnkiParameters.bind(null, repository),
    record: (edge: ImportedMembership, now: number) => recordMemoryEvent(repository, edge, now),
    markSeeded: () => repository.setSetting('studySeededV3', true),
    deckTitles: (parentId: string | null): Array<{ title: unknown }> =>
      repository
        .query('SELECT title FROM review_decks WHERE deleted_at IS NULL AND parent_id IS ?')
        .all(parentId) as Array<{ title: unknown }>,
    registeredAsset: (): Pick<StatementSync, 'get'> => repository.query('SELECT 1 FROM assets WHERE relative_path=?'),
  };
}

export function bindAnkiExport(repository: Repository) {
  return {
    ...bindCommon(repository),
    appendReview: (eventId: string) => appendSyncOp(repository, 'review', eventId),
    annotateHistory: (nodeIds: string[]) => annotateAnkiTrainingContext(repository, nodeIds),
    index: (id: string, options?: { deferBody: true }) => ftsIndexSync(repository, id, options),
    source: (): Pick<StatementSync, 'get'> => repository.query('SELECT details FROM anki_sources WHERE source_key=?'),
    links: (): Pick<StatementSync, 'all'> =>
      repository.query('SELECT external_id,node_id FROM external_links WHERE system=?'),
    lastPosition: (): Pick<StatementSync, 'get'> => repository.query('SELECT COALESCE(MAX(position),0) p FROM nodes'),
    addNode: (): Pick<StatementSync, 'run'> =>
      repository.query(`INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,anchor,position,metadata,created_at,updated_at,folder_id,priority,study_ready)
  VALUES(?,?,NULL,?,?,?,?,NULL,?,?,?,?,?,NULL,?)`),
    addLink: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT INTO external_links(node_id,system,external_id,details) VALUES(?,?,?,?)'),
    addSource: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT INTO anki_sources(source_key,imported_at,details) VALUES(?,?,?)'),
    deck: (): Pick<StatementSync, 'get'> => repository.query('SELECT deleted_at FROM review_decks WHERE id=?'),
    position: (): Pick<StatementSync, 'get'> => repository.query('SELECT position FROM nodes WHERE id=?'),
    folderTitles: (parentId: string | null): Array<{ title: unknown }> =>
      repository
        .query("SELECT title FROM nodes WHERE deleted_at IS NULL AND kind='folder' AND parent_id IS ?")
        .all(parentId) as Array<{ title: unknown }>,
    addDeck: (): Pick<StatementSync, 'run'> =>
      repository.query(`INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at)
       VALUES(?,?,?,?,?,?)`),
    overrides: (): Pick<StatementSync, 'get'> =>
      repository.query('SELECT overrides FROM deck_settings WHERE folder_id=?'),
    addPreset: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)'),
    addReview: (): Pick<StatementSync, 'run'> =>
      repository.query(
        "INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,review_deck_id) VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6',?,?,?,0,?,?,?)",
      ),
    rawLog: (): Pick<StatementSync, 'run'> =>
      repository.query(
        'INSERT INTO anki_review_log(source_key,review_id,card_id,node_id,reviewed_at,raw) VALUES(?,?,?,?,?,?) ON CONFLICT(source_key,review_id) DO UPDATE SET node_id=COALESCE(anki_review_log.node_id,excluded.node_id)',
      ),
    reviewLog: (): Pick<StatementSync, 'run'> =>
      repository.query(
        'INSERT OR IGNORE INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,?,?,?,?)',
      ),
    enablePush: (): Pick<StatementSync, 'run'> =>
      repository.query('UPDATE nodes SET push_ready=1 WHERE id IN(SELECT node_id FROM external_links WHERE system=?)'),
    addTags: (): Pick<StatementSync, 'run'> =>
      repository.query(
        "INSERT OR IGNORE INTO node_tags SELECT n.id,j.value FROM nodes n,json_each(n.metadata,'$.anki.tags') j WHERE j.type='text' AND n.id IN(SELECT node_id FROM external_links WHERE system=?)",
      ),
    addReading: (): Pick<StatementSync, 'run'> =>
      repository.query(
        'INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) SELECT r.node_id,?,CASE WHEN r.enabled=0 THEN 1 ELSE 0 END FROM review_cards r JOIN external_links e ON e.node_id=r.node_id WHERE e.system=?',
      ),
    updateSource: (): Pick<StatementSync, 'run'> =>
      repository.query('UPDATE anki_sources SET details=? WHERE source_key=?'),
  };
}

export function bindAnkiPackage(repository: Repository) {
  return {
    ...bindCommon(repository),
    dayStartHour: () => normalizeSettings(repository.getSetting('studySettings')).dayStartHour,
    history: importAnkiRevlogs.bind(null, repository),
    ensureDefaultFolder: repository.ensureDefaultFolder.bind(repository),
    index: (id: string) => ftsIndexSync(repository, id, { deferBody: true }),
    addSource: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT OR IGNORE INTO anki_sources(source_key,imported_at,details) VALUES(?,?,?)'),
    links: (): Pick<StatementSync, 'all'> =>
      repository.query('SELECT external_id, node_id FROM external_links WHERE system=?'),
    lastDeck: (): Pick<StatementSync, 'get'> =>
      repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM review_decks'),
    findDeck: (): Pick<StatementSync, 'get'> =>
      repository.query('SELECT id FROM review_decks WHERE parent_id IS ? AND title=? AND deleted_at IS NULL LIMIT 1'),
    addDeck: (): Pick<StatementSync, 'run'> =>
      repository.query(
        'INSERT OR IGNORE INTO review_decks(id,parent_id,title,position,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      ),
    lastPosition: (): Pick<StatementSync, 'get'> =>
      repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM nodes WHERE folder_id=?'),
    addNode: (): Pick<StatementSync, 'run'> =>
      repository.query(`INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,anchor,position,metadata,created_at,updated_at,folder_id,priority,study_ready,push_ready)
          VALUES(?,?,NULL,'cloze',?,?,?,NULL,?,?,?,?,?,NULL,?,1)`),
    addLink: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT OR IGNORE INTO external_links(node_id,system,external_id,details) VALUES(?,?,?,?)'),
    addTag: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)'),
    addReview: (): Pick<StatementSync, 'run'> =>
      repository.query(`INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,review_deck_id,learning_step,day_learning)
             VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6',?,?,?,0,?,?,?,?,?)`),
    addReading: (): Pick<StatementSync, 'run'> =>
      repository.query('INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) VALUES(?,?,0)'),
    updateSource: (): Pick<StatementSync, 'run'> =>
      repository.query('UPDATE anki_sources SET imported_at=?,details=? WHERE source_key=?'),
  };
}
