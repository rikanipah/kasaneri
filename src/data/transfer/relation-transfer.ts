/** 将体系归属、独立父卡、关联与先修关系按所选节点映射，并记录对应的记忆事件。 */
import { legacyRelationWriter } from '../migrations';
import { randomUUID } from 'node:crypto';
import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import { t } from '../../core/i18n';
import { DEFAULT_SYSTEM_FOLDER_ID, isSystemFolderId } from '../../core/model';
import {
  hasDirectedRelations,
  relatedSlot,
  type MemoryEdge,
  recordMemoryEvents,
  relatedRoleForOtherEnd,
} from '../../sync/op-reducers';
import type { Repository } from '../database';
import { parentFirstFolders } from './folder-order';

type Row = Record<string, SQLOutputValue>;
export type TransferLookup = Pick<ReadonlyMap<string, string>, 'get'>;
export type TransferNodes =
  | { selectedIds: string; selected: ReadonlySet<string> }
  | { nodes: TransferLookup; containerId: string; batchTitle?: string };

export function mappedNode(scope: TransferNodes, value: SQLOutputValue): string | undefined {
  if (typeof value !== 'string') return;
  if ('selected' in scope) return scope.selected.has(value) ? value : undefined;
  return scope.nodes.get(value);
}

function damaged(): never {
  throw Error(t('资料库完整性校验失败。'));
}

const inSelection = ' IN (SELECT value FROM json_each(?))';
export const selectedSystemFolders = `WITH RECURSIVE needed(id) AS (
  SELECT folder_id FROM system_cards WHERE node_id${inSelection}
  UNION
  SELECT f.parent_id FROM needed b JOIN system_folders f ON f.id=b.id WHERE f.parent_id IS NOT NULL
)
SELECT f.* FROM needed n LEFT JOIN system_folders f ON f.id=n.id ORDER BY n.id` as const;

function systemCardSql(selected: boolean) {
  // 只追所选成员的体系上行链；跨分类或环上的成员不可能从合法根抵达。
  return `WITH RECURSIVE picked AS (
    SELECT s.* FROM system_cards s JOIN nodes n ON n.id=s.node_id
    WHERE n.deleted_at IS NULL ${selected ? `AND s.node_id${inSelection}` : ''}
  ), ancestors(node_id,folder_id,parent_card_id) AS (
    SELECT node_id,folder_id,parent_card_id FROM picked
    UNION
    SELECT s.node_id,s.folder_id,s.parent_card_id FROM ancestors a JOIN system_cards s ON s.node_id=a.parent_card_id
  ), rooted(node_id,folder_id) AS (
    SELECT node_id,folder_id FROM ancestors WHERE parent_card_id IS NULL
    UNION ALL
    SELECT s.node_id,s.folder_id FROM rooted r JOIN ancestors s ON s.parent_card_id=r.node_id AND s.folder_id=r.folder_id
  )
  SELECT p.*,r.node_id AS rooted FROM picked p LEFT JOIN rooted r ON r.node_id=p.node_id` as const;
}

function relationSql(selected: boolean) {
  return `SELECT parent_id,child_id,kind,source_id,anchor,related_role FROM card_relations
    ${selected ? `WHERE parent_id${inSelection}` : ''} ORDER BY kind='memory',parent_id,child_id` as const;
}

const findTable = "SELECT 1 FROM main.sqlite_schema WHERE name=? AND type='table'";
const allFolders = 'SELECT * FROM system_folders WHERE deleted_at IS NULL';
const prerequisiteFields = 'prerequisite_id,dependent_id,mode,origin,dependent_anchor,prerequisite_anchor';
const allPrerequisites = `SELECT ${prerequisiteFields} FROM card_dependency_overrides` as const;
const pickedPrerequisites = `${allPrerequisites} WHERE prerequisite_id${inSelection}` as const;
const addPrerequisite = `INSERT INTO card_dependency_overrides(${prerequisiteFields}) VALUES(?,?,?,?,?,?)` as const;
type RelationRows =
  | typeof allFolders
  | typeof selectedSystemFolders
  | ReturnType<typeof systemCardSql>
  | ReturnType<typeof relationSql>
  | typeof allPrerequisites
  | typeof pickedPrerequisites;
type RelationSource = {
  prepare(sql: typeof findTable): Pick<StatementSync, 'get'>;
  prepare(sql: RelationRows): Pick<StatementSync, 'iterate'>;
};

type TransferEdge = MemoryEdge & {
  scope: 'system_card' | 'system_folder' | 'system_card_parent' | 'relation' | 'prerequisite';
};
type AddedEdge = TransferEdge & { state: 'on' };
type RemovedEdge = TransferEdge & { state: 'off'; scope: 'system_card_parent' | 'relation' | 'prerequisite' };

// 只在导出与合库边界接收完整库，按需准备语句，兼容没有对应关系表的旧库。
export function bindRelationTarget(repository: Repository) {
  return {
    record: (edges: Iterable<AddedEdge>) => recordMemoryEvents(repository, edges),
    converter: () => (hasDirectedRelations(repository) ? legacyRelationWriter(repository, 'card_relations') : null),
    slot: (a: string, b: string, role: 'parent' | 'child') => relatedSlot(repository, a, b, role),
    addFolder: (): Pick<StatementSync, 'run'> =>
      repository.query(
        'INSERT INTO system_folders(id,parent_id,title,position,created_at,updated_at) VALUES(?,?,?,?,?,?)',
      ),
    addCard: (): Pick<StatementSync, 'run'> =>
      repository.query(
        'INSERT INTO system_cards(node_id,folder_id,position,updated_at,parent_card_id) VALUES(?,?,?,?,?)',
      ),
    addRelation: (): Pick<StatementSync, 'run'> =>
      repository.query(`INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role)
    VALUES(?,?,?,?,?,?)`),
    addDependency: (): Pick<StatementSync, 'run'> => repository.query(addPrerequisite),
  };
}
type RelationTarget = ReturnType<typeof bindRelationTarget>;

export function bindDetachTarget(repository: Repository) {
  const touched = (a: string, b: string) => a + inSelection + ' OR ' + b + inSelection;
  const parents = touched('node_id', 'parent_card_id');
  const relations = touched('parent_id', 'child_id');
  const deps = touched('dependent_id', 'prerequisite_id');
  return {
    record: (edges: Iterable<RemovedEdge>) => recordMemoryEvents(repository, edges),
    parents: (): Pick<StatementSync, 'iterate'> =>
      repository.query(
        'SELECT node_id,parent_card_id FROM system_cards WHERE parent_card_id IS NOT NULL AND (' + parents + ')',
      ),
    unlinkParents: (): Pick<StatementSync, 'run'> =>
      repository.query(
        `UPDATE system_cards SET parent_card_id=NULL,updated_at=? WHERE parent_card_id${inSelection} AND NOT (node_id${inSelection})`,
      ),
    relations: (): Pick<StatementSync, 'iterate'> =>
      repository.query('SELECT parent_id,child_id,kind FROM card_relations WHERE ' + relations),
    removeRelations: (): Pick<StatementSync, 'run'> =>
      repository.query('DELETE FROM card_relations WHERE ' + relations),
    dependencies: (): Pick<StatementSync, 'iterate'> =>
      repository.query('SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE ' + deps),
    removeDependencies: (): Pick<StatementSync, 'run'> =>
      repository.query('DELETE FROM card_dependency_overrides WHERE ' + deps),
  };
}
type DetachTarget = ReturnType<typeof bindDetachTarget>;

function* systemFolders(
  target: RelationTarget,
  source: RelationSource,
  scope: TransferNodes,
): Generator<AddedEdge, Map<string, string>> {
  const selected = 'selectedIds' in scope;
  const batch = !selected && scope.batchTitle;
  const folders = new Map<string, Row>();
  const rows = selected
    ? source.prepare(selectedSystemFolders).iterate(scope.selectedIds)
    : source.prepare(allFolders).iterate();
  for (const row of rows) {
    if (
      typeof row.id !== 'string' ||
      !isSystemFolderId(row.id) ||
      row.deleted_at !== null ||
      typeof row.title !== 'string' ||
      !row.title.trim()
    )
      damaged();
    if (row.id === DEFAULT_SYSTEM_FOLDER_ID) {
      if (row.parent_id !== null) damaged();
      if (!batch) continue;
    }
    folders.set(row.id, row);
  }
  const keys = new Map<string, string>([[DEFAULT_SYSTEM_FOLDER_ID, DEFAULT_SYSTEM_FOLDER_ID]]);
  const write = target.addFolder();
  let root: string | null = null;
  if (batch) {
    root = 'system-folder:' + randomUUID();
    const now = new Date().toISOString();
    write.run(root, DEFAULT_SYSTEM_FOLDER_ID, batch, Date.now(), now, now);
    yield {
      scope: 'system_folder',
      a: root,
      b: '__container__',
      state: 'on',
      payload: { title: batch, parentId: DEFAULT_SYSTEM_FOLDER_ID, position: Date.parse(now) },
    };
  }
  for (const old of parentFirstFolders(folders, r => (r.parent_id === null ? null : String(r.parent_id)))) {
    const r = folders.get(old)!;
    const parentId = r.parent_id === null ? root : (keys.get(String(r.parent_id)) ?? damaged());
    const id = selected ? old : 'system-folder:' + randomUUID();
    keys.set(old, id);
    write.run(id, parentId, r.title, r.position, r.created_at, r.updated_at);
    yield {
      scope: 'system_folder',
      a: id,
      b: '__container__',
      state: 'on',
      payload: { title: r.title, parentId, position: r.position },
    };
  }
  return keys;
}

function* systemCards(target: RelationTarget, source: RelationSource, scope: TransferNodes): Generator<AddedEdge> {
  const folders = yield* systemFolders(target, source, scope);
  const selected = 'selectedIds' in scope;
  const sql = systemCardSql(selected);
  const write = target.addCard();
  for (const r of source.prepare(sql).iterate(...(selected ? [scope.selectedIds] : []))) {
    const id = mappedNode(scope, r.node_id) ?? damaged();
    const folderId = folders.get(String(r.folder_id)) ?? damaged();
    if (r.rooted === null) damaged();
    const parent = mappedNode(scope, r.parent_card_id) ?? null;
    write.run(id, folderId, r.position, r.updated_at, parent);
    yield {
      scope: 'system_card',
      a: id,
      b: '__membership__',
      state: 'on',
      payload: { containerId: folderId, position: r.position },
    };
    if (parent) yield { scope: 'system_card_parent', a: id, b: parent, state: 'on', payload: {} };
  }
}

function* cardRelations(target: RelationTarget, source: RelationSource, scope: TransferNodes): Generator<AddedEdge> {
  const convert = target.converter();
  const insert = target.addRelation();
  const rows = source.prepare(relationSql('selectedIds' in scope));
  for (const r of rows.iterate(...('selectedIds' in scope ? [scope.selectedIds] : []))) {
    let a = mappedNode(scope, r.parent_id),
      b = mappedNode(scope, r.child_id);
    if (!a || !b) continue;
    const kind = String(r.kind);
    const sourceId = mappedNode(scope, r.source_id) ?? null;
    if (r.source_id !== null && sourceId !== a && sourceId !== b) damaged();
    if (convert && kind === 'memory') {
      const edge = convert({
        parent_id: a,
        child_id: b,
        related_role: null,
        source_id: sourceId,
        anchor: r.anchor === null ? null : String(r.anchor),
      });
      yield {
        scope: 'relation',
        a: edge.a,
        b: edge.b,
        state: 'on',
        payload: {
          kind: 'related',
          role: edge.role,
          ...(edge.a > edge.b ? { reverseSlot: true } : {}),
          ...(edge.source ? { sourceId: edge.source, anchor: edge.anchor ? JSON.parse(edge.anchor) : null } : {}),
        },
      };
      continue;
    }
    let role = r.related_role;
    if (convert && kind === 'related' && (role === 'child' || role === 'parent')) {
      const slot = target.slot(a, b, role === 'parent' ? 'parent' : 'child');
      a = slot.a;
      b = slot.b;
      role = slot.role ?? null;
    } else if (kind !== 'memory' && a > b) {
      [a, b] = [b, a];
      if (role === 'parent' || role === 'child') role = relatedRoleForOtherEnd(role);
    }
    insert.run(a, b, kind, sourceId, r.anchor, role);
    const payload =
      kind === 'related'
        ? {
            kind,
            role,
            ...(a > b ? { reverseSlot: true } : {}),
            ...(sourceId ? { sourceId, anchor: r.anchor ? JSON.parse(String(r.anchor)) : null } : {}),
          }
        : { kind };
    yield { scope: 'relation', a, b, state: 'on', payload };
  }
}

function* prerequisites(target: RelationTarget, source: RelationSource, scope: TransferNodes): Generator<AddedEdge> {
  const write = target.addDependency();
  const rows = source.prepare('selectedIds' in scope ? pickedPrerequisites : allPrerequisites);
  for (const r of rows.iterate(...('selectedIds' in scope ? [scope.selectedIds] : []))) {
    const a = mappedNode(scope, r.dependent_id),
      b = mappedNode(scope, r.prerequisite_id);
    if (!a || !b) continue;
    write.run(b, a, r.mode, r.origin, r.dependent_anchor, r.prerequisite_anchor);
    const payload = {
      mode: r.mode,
      origin: r.origin,
      dependentAnchor: r.dependent_anchor ? JSON.parse(String(r.dependent_anchor)) : null,
      prerequisiteAnchor: r.prerequisite_anchor ? JSON.parse(String(r.prerequisite_anchor)) : null,
    };
    yield { scope: 'prerequisite', a, b, state: 'on', payload };
  }
}

export function transferRelations(target: RelationTarget, source: RelationSource, scope: TransferNodes): void {
  target.record(transferredEdges(target, source, scope));
}

function* transferredEdges(target: RelationTarget, source: RelationSource, scope: TransferNodes): Generator<AddedEdge> {
  const exists = source.prepare(findTable);
  if (exists.get('system_cards')) yield* systemCards(target, source, scope);
  if (exists.get('card_relations')) yield* cardRelations(target, source, scope);
  if (exists.get('card_dependency_overrides')) yield* prerequisites(target, source, scope);
}

/** 切断跨出导出范围的体系父卡，先保留撤销与同步所需端点，再删除各边。 */
export function detachTransferredRelations(db: DetachTarget, ids: string): void {
  db.record(detachedEdges(db, ids));
}

function* detachedEdges(db: DetachTarget, ids: string): Generator<RemovedEdge> {
  for (const r of db.parents().iterate(ids, ids))
    yield {
      scope: 'system_card_parent',
      a: String(r.node_id),
      b: String(r.parent_card_id),
      state: 'off',
      payload: {},
    };
  db.unlinkParents().run(Date.now(), ids, ids);
  for (const r of db.relations().iterate(ids, ids))
    yield {
      scope: 'relation',
      a: String(r.parent_id),
      b: String(r.child_id),
      state: 'off',
      payload: {
        kind: r.kind,
        ...(r.kind === 'related' && String(r.parent_id) > String(r.child_id) ? { reverseSlot: true } : {}),
      },
    };
  db.removeRelations().run(ids, ids);
  for (const r of db.dependencies().iterate(ids, ids))
    yield {
      scope: 'prerequisite',
      a: String(r.dependent_id),
      b: String(r.prerequisite_id),
      state: 'off',
      payload: {},
    };
  db.removeDependencies().run(ids, ids);
}

const siblingCheck =
  `SELECT 1 FROM card_relations WHERE kind='sibling' AND parent_id${inSelection} AND child_id${inSelection} LIMIT 1` as const;
const siblingOrder = `WITH ranked AS (
    SELECT id,position,title,kind,created_at,updated_at,row_number() OVER (ORDER BY position,id) AS seq
    FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' AND id${inSelection}
  )
  SELECT 0 AS edge,seq AS a,0 AS b,position,title,kind,created_at,updated_at,id FROM ranked
  UNION ALL
  SELECT 1,min(p.seq,c.seq),max(p.seq,c.seq),NULL,NULL,NULL,NULL,NULL,NULL
    FROM ranked p JOIN card_relations r ON r.parent_id=p.id JOIN ranked c ON c.id=r.child_id
    WHERE r.kind='sibling'
  ORDER BY edge,a,b` as const;
const siblingContent = `SELECT pick.key,n.content,n.answer,n.content_objects,n.answer_objects,
    r.node_id IS NOT NULL AS scheduled,r.due_at,r.interval_ms,r.last_read_at
    FROM json_each(?) pick CROSS JOIN nodes n ON n.id=pick.value LEFT JOIN reading_state r ON r.node_id=n.id`;
const reviewFields =
  'r.event_id,r.node_id,r.reviewed_at,r.rating,r.algorithm_version,r.before_state,r.after_state,r.undone_at';
const sourceReviews = `SELECT ${reviewFields} FROM hist.review_log r WHERE r.node_id IN (SELECT value FROM json_each(?))
      ORDER BY r.node_id,r.reviewed_at,r.rowid` as const;
const targetReviews = `SELECT ${reviewFields},s.seq,wanted.key FROM json_each(?) wanted
      CROSS JOIN hist.review_log r ON r.event_id=wanted.value
      CROSS JOIN sync_op_stream s ON s.event_id=r.event_id AND s.kind='review'` as const;
const targetReviewCount = `SELECT count(*) AS n FROM hist.review_log WHERE node_id${inSelection}` as const;

type SiblingReader = {
  query(sql: typeof siblingCheck): Pick<StatementSync, 'get'>;
  query(sql: typeof siblingOrder | typeof siblingContent): Pick<StatementSync, 'iterate'>;
};
type SiblingSource = SiblingReader & {
  query(sql: typeof sourceReviews): Pick<StatementSync, 'iterate'>;
};
type SiblingTarget = SiblingReader & {
  query(sql: typeof targetReviews): Pick<StatementSync, 'iterate'>;
  query(sql: typeof targetReviewCount): Pick<StatementSync, 'get'>;
};

/** 旧合入只调整目录前缀；卡片按导出库的位置与原编号顺序写入连续位置。 */
export function sameSiblingEdges(
  source: SiblingSource,
  cards: readonly string[],
  target: SiblingTarget,
  imported: readonly string[],
  certify?: { digest(row: Row): string; expected(row: Row, mapped: string): Row },
): boolean {
  const left = JSON.stringify(cards),
    right = JSON.stringify(imported);
  if (!certify && !source.query(siblingCheck).get(left, left)) return !target.query(siblingCheck).get(right, right);

  // 收据复验时，以原合入的持久序号建立逐卡映射，再核实原文与排程；正文不参与排序或匹配。
  const pairs = new Map<string, string>();
  // 仅复习事实要求独立的 review 事件。按卡核对事件、前后状态与顺序；不同卡不比较序号。
  const reviewBatch = () => {
    if (!certify) return true;
    const read = source.query(sourceReviews);
    const received = target.query(targetReviews);
    const expected = new Map<string, string>();
    let previous: SQLOutputValue = null;
    let last = 0,
      total = 0;
    const compare = () => {
      let index = 0;
      for (const { seq, key, ...row } of received.iterate(JSON.stringify([...expected.keys()]))) {
        const id = String(row.event_id);
        if (
          key !== index++ ||
          typeof seq !== 'number' ||
          !Number.isSafeInteger(seq) ||
          seq < 1 ||
          (row.node_id === previous && seq <= last) ||
          certify.digest(row) !== expected.get(id)
        )
          return false;
        expected.delete(id);
        previous = row.node_id;
        last = seq;
      }
      return expected.size === 0;
    };
    for (const row of read.iterate(JSON.stringify([...pairs.keys()]))) {
      const to = pairs.get(String(row.node_id));
      if (!to) return false;
      const copy = certify.expected(row, to);
      const id = String(copy.event_id);
      if (expected.has(id)) return false;
      expected.set(id, certify.digest(copy));
      total++;
      if (expected.size === 128 && !compare()) return false;
    }
    if (expected.size && !compare()) return false;
    const count = target.query(targetReviewCount);
    return total === count.get(JSON.stringify([...pairs.values()]))?.n;
  };
  const verifyBatch = () => {
    if (!certify || !pairs.size) return true;
    const originals = source.query(siblingContent).iterate(JSON.stringify([...pairs.keys()]));
    const copies = target.query(siblingContent).iterate(JSON.stringify([...pairs.values()]));
    let index = 0;
    try {
      for (const row of originals) {
        const copy = copies.next();
        if (copy.done || row.key !== index++ || Object.keys(row).some(field => row[field] !== copy.value[field]))
          return false;
      }
      if (index !== pairs.size || !copies.next().done) return false;
    } finally {
      copies.return?.();
    }
    if (!reviewBatch()) return false;
    pairs.clear();
    return true;
  };
  const receiver = target.query(siblingOrder).iterate(right);
  let seen = 0,
    last: number | undefined;
  try {
    for (const original of source.query(siblingOrder).iterate(left)) {
      const next = receiver.next();
      if (next.done) return false;
      const copy = next.value;
      if (original.edge !== copy.edge || original.a !== copy.a || original.b !== copy.b) return false;
      if (original.edge === 1) continue;
      if (
        original.kind !== copy.kind ||
        original.created_at !== copy.created_at ||
        original.updated_at !== copy.updated_at
      )
        return false;
      if (typeof original.title !== 'string' || typeof copy.title !== 'string') return false;
      const title = original.title.trim();
      if (
        !title ||
        (title !== copy.title &&
          !(copy.title.startsWith(title) && /^\((?:[2-9]|[1-9]\d+)\)$/.test(copy.title.slice(title.length))))
      )
        return false;
      const pos = copy.position;
      if (
        !Number.isSafeInteger(original.position) ||
        typeof pos !== 'number' ||
        !Number.isSafeInteger(pos) ||
        (last !== undefined && pos !== last + 1)
      )
        return false;
      last = pos;
      seen++;
      if (certify) {
        if (typeof original.id !== 'string' || typeof copy.id !== 'string') return false;
        pairs.set(original.id, copy.id);
        if (pairs.size === 128 && !verifyBatch()) return false;
      }
    }
    return seen === cards.length && receiver.next().done === true && verifyBatch();
  } finally {
    receiver.return?.();
  }
}
