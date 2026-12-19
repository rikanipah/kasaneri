/** 移动凭据的快照读取边界，保持投影字段、遍历顺序及绑定范围与旧凭据一致。 */
import type { StatementSync } from 'node:sqlite';
import type { selectedAnkiSources } from './anki-transfer';
import type { selectedSystemFolders } from './relation-transfer';

// 只投影受移除影响的数据。外部指向所选节点的关系、未选子卡的挂接变化也会改变结果。
const inSet = 'IN (SELECT value FROM json_each(?))';
export const projections = [
  ['node_tags', 1, `SELECT * FROM node_tags WHERE node_id ${inSet} ORDER BY node_id,tag`],
  ['node_assets', 1, `SELECT * FROM node_assets WHERE node_id ${inSet} ORDER BY node_id,asset_id`],
  ['reading_state', 1, `SELECT * FROM reading_state WHERE node_id ${inSet} ORDER BY node_id`],
  ['review_cards', 1, `SELECT * FROM review_cards WHERE node_id ${inSet} ORDER BY node_id`],
  ['hist.review_log', 1, `SELECT * FROM hist.review_log WHERE node_id ${inSet} ORDER BY node_id,reviewed_at,event_id`],
  [
    'hist.reading_log',
    1,
    `SELECT * FROM hist.reading_log WHERE node_id ${inSet} ORDER BY node_id,reviewed_at,event_id`,
  ],
  [
    'hist.study_operations',
    1,
    `SELECT * FROM hist.study_operations WHERE node_id ${inSet} ORDER BY node_id,session_id,reviewed_at,event_id`,
  ],
  [
    'hist.anki_review_log',
    1,
    `SELECT * FROM hist.anki_review_log WHERE node_id ${inSet} ORDER BY source_key,review_id`,
  ],
  ['external_links', 1, `SELECT * FROM external_links WHERE node_id ${inSet} ORDER BY node_id,system,external_id`],
  ['creation_undo', 1, `SELECT * FROM creation_undo WHERE node_id ${inSet} ORDER BY node_id`],
  ['trash', 1, `SELECT * FROM trash WHERE node_id ${inSet} ORDER BY node_id`],
  ['deck_settings', 1, `SELECT * FROM deck_settings WHERE folder_id ${inSet} ORDER BY folder_id`],
  ['system_cards', 2, `SELECT * FROM system_cards WHERE node_id ${inSet} OR parent_card_id ${inSet} ORDER BY node_id`],
  [
    'card_relations',
    3,
    `SELECT * FROM card_relations WHERE parent_id ${inSet} OR child_id ${inSet} OR source_id ${inSet} ORDER BY parent_id,child_id,kind`,
  ],
  [
    'card_dependency_overrides',
    2,
    `SELECT * FROM card_dependency_overrides WHERE prerequisite_id ${inSet} OR dependent_id ${inSet} ORDER BY prerequisite_id,dependent_id`,
  ],
] as const;

export const proofParents =
  "WITH RECURSIVE parents(id) AS (SELECT value FROM json_each(?) UNION SELECT n.parent_id FROM nodes n JOIN parents p ON p.id=n.id WHERE n.parent_id IS NOT NULL) SELECT id,parent_id,title,deleted_at FROM nodes WHERE id IN (SELECT id FROM parents) AND kind='folder' ORDER BY id";
export const proofAssets = 'SELECT * FROM assets WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id';
export const subtree =
  'WITH RECURSIVE subtree(id) AS (SELECT ? UNION SELECT n.id FROM nodes n JOIN subtree s ON n.parent_id=s.id WHERE n.deleted_at IS NULL) SELECT id FROM subtree';
export const proofNodes = `SELECT * FROM nodes WHERE deleted_at IS NULL AND id ${inSet} ORDER BY id` as const;
export const proofChildren =
  `SELECT id,parent_id,source_id,kind,deleted_at FROM nodes WHERE parent_id ${inSet} OR source_id ${inSet} ORDER BY id` as const;

export type AssetReader = { query(sql: typeof proofAssets): Pick<StatementSync, 'iterate'> };
export type VersionReader = AssetReader & {
  readonly dataDir: string;
  query(
    sql:
      | typeof proofNodes
      | typeof proofChildren
      | typeof proofParents
      | typeof selectedSystemFolders
      | typeof selectedAnkiSources
      | (typeof projections)[number][2],
  ): Pick<StatementSync, 'iterate'>;
};
type TransactionReader = {
  readonly db: {
    readonly isTransaction: boolean;
    exec(sql: 'BEGIN' | 'COMMIT' | 'ROLLBACK'): void;
  };
};
export type GenerationReader = {
  query(
    sql: 'SELECT total_changes() AS writes' | 'PRAGMA main.data_version' | 'PRAGMA hist.data_version',
  ): Pick<StatementSync, 'get'>;
};
export type ProofReader = VersionReader & TransactionReader & GenerationReader;

export function readView<T>(db: TransactionReader, run: () => T): T {
  if (db.db.isTransaction) return run();
  db.db.exec('BEGIN');
  try {
    const result = run();
    db.db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.db.isTransaction) db.db.exec('ROLLBACK');
    throw error;
  }
}
