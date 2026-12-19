/** 合库源端的结构读取、临时标题去重、编号映射和父目录排序。只在同一个快照连接内维护临时表。 */
import { randomUUID } from 'node:crypto';
import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import { t } from '../../core/i18n';

type Row = Record<string, SQLOutputValue>;
const tableSql = "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1";
type TableReader = { prepare(sql: typeof tableSql): Pick<StatementSync, 'get'> };

export function hasTable(db: TableReader, table: string): boolean {
  return Boolean(db.prepare(tableSql).get(table));
}

export function makeFreshId(prefix: string): string {
  return `${prefix}${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

type TitleTable = 'merge_titles' | 'merge_roots' | 'merge_deck_titles';
type TitleStore = {
  exec(
    sql: `CREATE TEMP TABLE ${TitleTable}(title TEXT PRIMARY KEY, suffix INTEGER NOT NULL DEFAULT 2) WITHOUT ROWID`,
  ): void;
  prepare(
    sql:
      | `INSERT OR IGNORE INTO temp.${TitleTable}(title) VALUES(?)`
      | `UPDATE temp.${TitleTable} SET suffix=? WHERE title=?`,
  ): Pick<StatementSync, 'run'>;
  prepare(sql: `SELECT suffix FROM temp.${TitleTable} WHERE title=?`): Pick<StatementSync, 'get'>;
};

/** 临时表只属于本次合并的连接。标题冲突按原有次序解决，不把目标库的全部标题留在 JS 堆里。 */
export function mergeTitles(source: TitleStore, titles: Iterable<Row>, table: TitleTable) {
  source.exec(`CREATE TEMP TABLE ${table}(title TEXT PRIMARY KEY, suffix INTEGER NOT NULL DEFAULT 2) WITHOUT ROWID`);
  const insert = source.prepare(`INSERT OR IGNORE INTO temp.${table}(title) VALUES(?)`);
  for (const row of titles) insert.run(row.title);
  const lookup = source.prepare(`SELECT suffix FROM temp.${table} WHERE title=?`);
  const advance = source.prepare(`UPDATE temp.${table} SET suffix=? WHERE title=?`);
  return (title: string) => {
    if (insert.run(title).changes) return title;
    // 本次合并只增加标题，已使用的后缀不会重新空出。
    let suffix = Number(lookup.get(title)!.suffix);
    while (!insert.run(`${title}(${suffix})`).changes) suffix++;
    advance.run(suffix + 1, title);
    return `${title}(${suffix})`;
  };
}

type IdTable = 'merge_nodes' | 'merge_decks';
type IdStore = {
  exec(sql: `CREATE TEMP TABLE ${IdTable}(id TEXT PRIMARY KEY, mapped TEXT NOT NULL) WITHOUT ROWID`): void;
  prepare(sql: `INSERT INTO temp.${IdTable} VALUES(?,?)`): Pick<StatementSync, 'run'>;
  prepare(sql: `SELECT mapped FROM temp.${IdTable} WHERE id=?`): Pick<StatementSync, 'get'>;
};

/** 节点和牌组分开登记，历史与关系复用同一连接上的临时映射。 */
export function mergeIds(src: IdStore, table: IdTable) {
  src.exec(`CREATE TEMP TABLE ${table}(id TEXT PRIMARY KEY, mapped TEXT NOT NULL) WITHOUT ROWID`);
  const insert = src.prepare(`INSERT INTO temp.${table} VALUES(?,?)`);
  const lookup = src.prepare(`SELECT mapped FROM temp.${table} WHERE id=?`);
  return {
    set(id: string, mapped: string) {
      insert.run(id, mapped);
    },
    get(id: string) {
      return lookup.get(id)?.mapped as string | undefined;
    },
  };
}

const columns = `id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
                   anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready`;
const from = 'FROM nodes WHERE deleted_at IS NULL';
const createFolders = 'CREATE TEMP TABLE merge_folders(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,parent TEXT)';
const addFolder = 'INSERT INTO temp.merge_folders(id,parent) VALUES(?,?)';
const folderIds = `SELECT id,parent_id ${from} AND kind='folder' ORDER BY position,id` as const;
const cardIds = `SELECT id ${from} AND kind<>'folder'` as const;
const nodeSql = `SELECT ${columns} FROM nodes WHERE id=?` as const;
const orderFolders = `CREATE INDEX temp.merge_children ON merge_folders(parent,seq);
      CREATE TEMP TABLE merge_order(seq INTEGER PRIMARY KEY,id TEXT UNIQUE);
      INSERT INTO temp.merge_order(id) SELECT f.id FROM temp.merge_folders f
        WHERE NOT EXISTS(SELECT 1 FROM temp.merge_folders p WHERE p.id=f.parent) ORDER BY f.seq`;
const takeFolder = 'SELECT id FROM temp.merge_order WHERE seq=?';
const appendChildren = 'INSERT INTO temp.merge_order(id) SELECT id FROM temp.merge_folders WHERE parent=? ORDER BY seq';
const orderedFolders = (ordered: 'merge_order' | 'merge_folders') =>
  `SELECT id FROM temp.${ordered} ORDER BY seq` as const;
const orderedCards = `SELECT id ${from} AND kind<>'folder' ORDER BY position,id` as const;
type NodeStore = {
  exec(sql: typeof createFolders | typeof orderFolders): void;
  prepare(sql: typeof addFolder | typeof appendChildren): Pick<StatementSync, 'run'>;
  prepare(sql: typeof nodeSql | typeof takeFolder): Pick<StatementSync, 'get'>;
  prepare(
    sql: typeof folderIds | typeof cardIds | typeof orderedCards | ReturnType<typeof orderedFolders>,
  ): Pick<StatementSync, 'iterate'>;
};

/** 先排目录，再逐行交付卡片。正文不进入目录排序或标识映射。 */
export function* mergeNodes(src: NodeStore, idMap: ReturnType<typeof mergeIds>): Generator<Row> {
  src.exec(createFolders);
  const remember = src.prepare(addFolder);
  let folderCount = 0;
  let reorder = false;
  for (const n of src.prepare(folderIds).iterate()) {
    const id = String(n.id);
    remember.run(id, n.parent_id || null);
    folderCount++;
    if (id === 'folder:unfiled') continue;
    if (n.parent_id && !idMap.get(String(n.parent_id))) reorder = true;
    idMap.set(id, makeFreshId('mf_'));
  }
  for (const n of src.prepare(cardIds).iterate()) {
    if (n.id !== 'folder:unfiled') idMap.set(String(n.id), makeFreshId('mc_'));
  }
  const node = src.prepare(nodeSql);
  if (reorder) {
    // 与父目录优先的广度遍历一致，读取和追加分开执行，避免遍历过程中修改游标所在的表。
    src.exec(orderFolders);
    const take = src.prepare(takeFolder);
    const append = src.prepare(appendChildren);
    for (let i = 1; i <= folderCount; i++) {
      const entry = take.get(i);
      if (!entry) throw Error(t('目录包含循环关系。'));
      append.run(entry.id);
    }
  }
  const ordered = reorder ? 'merge_order' : 'merge_folders';
  for (const row of src.prepare(orderedFolders(ordered)).iterate()) yield node.get(row.id)!;
  // 排序只携带标识，避免长正文进入排序区。
  for (const row of src.prepare(orderedCards).iterate()) yield node.get(row.id)!;
}
