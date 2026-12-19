/** 旧父子边转手动关联。只在统一备份之后由升级事务显式调用。 */
import { publishConvertedRelations } from './converted-relations';
import type { Repository } from '../../core/model';
import { validRelatedAnchor, hasDirectedRelations } from '../../sync/op-reducers';

type Edge = {
  parent_id: string;
  child_id: string;
  source_id: string | null;
  anchor: string | null;
  related_role: string | null;
};
function highlight(row: Edge) {
  if (!row.anchor || (row.source_id !== row.parent_id && row.source_id !== row.child_id)) return null;
  try {
    const parsed = JSON.parse(row.anchor);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const value = { ...parsed, highlight: 'related' };
    if (!validRelatedAnchor(value)) return null;
    return parsed.highlight === 'related' ? row.anchor : JSON.stringify(value);
  } catch {
    return null;
  }
}

export function migrateRelationsV48(db: Repository) {
  return db.transaction(() => {
    const saved = db.query("SELECT 1 FROM main.sqlite_schema WHERE name='relation_upgrade_v48'").get();
    if (hasDirectedRelations(db)) {
      if (!saved || db.query("SELECT 1 FROM card_relations WHERE kind='memory' LIMIT 1").get())
        throw Error('关联升级凭据不完整。');
      return false;
    }
    if (saved) throw Error('关联升级凭据已存在。');
    const columns = db
      .query('PRAGMA table_info(card_relations)')
      .all()
      .map(row => String(row.name))
      .sort();
    if (columns.join(',') !== 'anchor,child_id,kind,parent_id,related_role,source_id')
      throw Error('关联表结构不匹配。');
    const schema = db
      .query(
        "SELECT sql FROM main.sqlite_schema WHERE tbl_name='card_relations' AND type IN ('index','trigger') AND sql IS NOT NULL",
      )
      .all();
    db.db.exec(`
      CREATE TABLE relation_upgrade_v48(parent_id TEXT NOT NULL,child_id TEXT NOT NULL,
        original TEXT NOT NULL,previous TEXT,outcome TEXT NOT NULL,conflict INTEGER NOT NULL,
        PRIMARY KEY(parent_id,child_id)) WITHOUT ROWID;
      CREATE TABLE relations_next(parent_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        child_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CONSTRAINT directed_relations_v48 CHECK(kind IN ('related','sibling')),
        source_id TEXT REFERENCES nodes(id) ON DELETE CASCADE,anchor TEXT,
        related_role TEXT CHECK(related_role IS NULL OR (kind='related' AND related_role IN ('parent','child','sibling'))),
        PRIMARY KEY(parent_id,child_id,kind), CHECK(parent_id<>child_id),
        CHECK(kind='related' OR parent_id<child_id)) WITHOUT ROWID;
      INSERT INTO relations_next SELECT parent_id,child_id,kind,source_id,anchor,related_role FROM card_relations WHERE kind<>'memory';
    `);
    const convert = legacyRelationWriter(db, 'relations_next');
    for (const raw of db
      .query("SELECT * FROM card_relations WHERE kind='memory' ORDER BY parent_id,child_id")
      .iterate()) {
      const row = raw as Edge;
      convert(row);
    }
    db.db.exec('DROP TABLE card_relations; ALTER TABLE relations_next RENAME TO card_relations;');
    for (const row of schema) db.db.exec(String(row.sql));
    if (db.query('PRAGMA foreign_key_check(card_relations)').get()) throw Error('关联升级完整性校验失败。');
    publishConvertedRelations(db);
    return true;
  });
}

export function legacyRelationWriter(db: Repository, table: 'relations_next' | 'card_relations') {
  const read = db.query(`SELECT * FROM ${table} WHERE parent_id=? AND child_id=? AND kind='related'`);
  const save = db.query(`INSERT INTO ${table} VALUES(?,?,'related',?,?,?)
      ON CONFLICT(parent_id,child_id,kind) DO UPDATE SET source_id=excluded.source_id,anchor=excluded.anchor,related_role=excluded.related_role`);
  const archive = db.query('INSERT INTO relation_upgrade_v48 VALUES(?,?,?,?,?,?)');
  return (row: Edge) => {
    let [a, b] = [row.parent_id, row.child_id].sort();
    let role = a === row.parent_id ? 'child' : 'parent';
    const prior = read.get(a, b) as Edge | undefined;
    const reverse = prior?.related_role && prior.related_role !== role;
    if (reverse) {
      [a, b] = [b, a];
      role = role === 'child' ? 'parent' : 'child';
      if (read.get(a, b)) throw Error('反向关联存储冲突。');
    }
    const existing = reverse ? undefined : prior;
    const oldAnchor = highlight(row);
    const keep = existing && highlight(existing);
    const useOld = !!oldAnchor && !keep;
    const conflict = !!(
      (row.anchor && !oldAnchor) ||
      (row.source_id && row.source_id !== a && row.source_id !== b) ||
      (existing?.anchor && !keep) ||
      (existing?.source_id && row.source_id && existing.source_id !== row.source_id) ||
      (oldAnchor && keep && oldAnchor !== keep)
    );
    const source = useOld
      ? row.source_id
      : (existing?.source_id ?? ([a, b].includes(row.source_id ?? '') ? row.source_id : null));
    save.run(a, b, source, useOld ? oldAnchor : (keep ?? null), role);
    archive.run(
      row.parent_id,
      row.child_id,
      JSON.stringify(row),
      prior ? JSON.stringify(prior) : null,
      reverse ? 'opposite' : prior ? 'merged' : 'converted',
      Number(conflict),
    );
    return { a, b, role, source, anchor: useOld ? oldAnchor : (keep ?? null) };
  };
}
