/** 对接旧事件中的父子方向和升级后可并存的双向关联。 */
import type { SelectReader, WriteStatement } from './ops-sql';
import { readRelatedRelation, readLatestRelationMemoryEvent } from './memory-sql';

const hasDirectedRelationsSql =
  "SELECT 1 FROM main.sqlite_schema WHERE name='card_relations' AND instr(sql,'directed_relations_v48')>0";
export function hasDirectedRelations(db: SelectReader<typeof hasDirectedRelationsSql, 'get'>) {
  return !!db.query(hasDirectedRelationsSql).get();
}

export function anchorPair(
  db: Parameters<typeof hasDirectedRelations>[0] & Parameters<typeof readRelatedRelation>[0],
  source: string,
  target: string,
): [string, string] {
  const [a, b] = [source, target].sort();
  if (hasDirectedRelations(db)) {
    const other = readRelatedRelation(db, b, a);
    if (other?.sourceId === source) {
      const first = readRelatedRelation(db, a, b);
      if (first?.sourceId === source && first.anchor && other.anchor) throw Error('两条关联高亮无法唯一定位。');
      if (!first?.anchor || first.sourceId !== source) return [b, a];
    }
  }
  return [a, b];
}

export function relatedSlot(
  db: Parameters<typeof anchorPair>[0],
  id: string,
  target: string,
  role?: 'parent' | 'child' | 'sibling',
) {
  const [a, b] = role ? [id, target].sort() : anchorPair(db, id, target);
  const desired = role && role !== 'sibling' && a !== id ? (role === 'child' ? 'parent' : 'child') : role;
  if (desired && desired !== 'sibling' && hasDirectedRelations(db)) {
    const first = readRelatedRelation(db, a, b);
    const inverse = desired === 'child' ? 'parent' : 'child';
    if (first?.role === desired) return { a, b, role: desired };
    const other = readRelatedRelation(db, b, a);
    if (other?.role === inverse || (first?.role && !other)) return { a: b, b: a, role: inverse };
    if (first?.role && other) throw Error('关联方向存在冲突。');
  }
  return { a, b, role: desired };
}

const addRoleSql = "INSERT INTO card_relations(parent_id,child_id,kind,related_role) VALUES(?,?,'related',?)";
const updateRoleSql = "UPDATE card_relations SET related_role=? WHERE parent_id=? AND child_id=? AND kind='related'";
const mergedSql = "SELECT 1 FROM relation_upgrade_v48 WHERE parent_id=? AND child_id=? AND outcome='merged'";
const deleteRoleSql = "DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'";
type RelationProjectionReader = Parameters<typeof relatedSlot>[0] & Parameters<typeof readLatestRelationMemoryEvent>[0];
export function projectLegacyRelation(
  db: RelationProjectionReader &
    SelectReader<typeof mergedSql, 'get'> &
    WriteStatement<typeof addRoleSql | typeof updateRoleSql | typeof deleteRoleSql>,
  parent: string,
  child: string,
  on: boolean,
  at: number,
  event: string,
) {
  const { a, b, role } = relatedSlot(db, parent, child, 'child');
  const existing = readRelatedRelation(db, a, b);
  const current = readLatestRelationMemoryEvent(db, 'relation', a, b, 'related');
  if (current && (current.updated_at > at || (current.updated_at === at && current.event_id >= event))) return;
  if (on) {
    if (!existing) db.query(addRoleSql).run(a, b, role ?? null);
    else if (!existing.role) db.query(updateRoleSql).run(role ?? null, a, b);
    return;
  }
  if (existing?.role !== role || current || db.query(mergedSql).get(parent, child)) return;
  db.query(deleteRoleSql).run(a, b);
}

// 旧接收端删除了暂存的反向边。只有主方向仍是升级补发，且反向没有独立新增记录，才可联动。
const reverseOnSql = `SELECT 1 FROM memory_events WHERE scope='relation' AND a_id=? AND b_id=?
  AND state='on' AND json_extract(payload,'$.kind')='related' LIMIT 1`;
const convertedEventSql = `SELECT state,json_extract(payload,'$.role') role FROM memory_events WHERE event_id=?`;
type ConvertedReader = RelationProjectionReader & SelectReader<typeof reverseOnSql | typeof convertedEventSql, 'get'>;

function temporaryRemoval(db: ConvertedReader, a: string, b: string, at: number) {
  const reverse = readLatestRelationMemoryEvent(db, 'relation', b, a, 'related');
  return (
    !!reverse &&
    reverse.updated_at > at &&
    db.query(convertedEventSql).get(reverse.event_id)?.state === 'off' &&
    !db.query(reverseOnSql).get(b, a)
  );
}

export function applyTemporaryRemoval(
  db: ConvertedReader & WriteStatement<typeof deleteRoleSql>,
  a: string,
  b: string,
) {
  const latest = readLatestRelationMemoryEvent(db, 'relation', a, b, 'related');
  if (!latest?.event_id.startsWith('memory:v48:') || !temporaryRemoval(db, a, b, latest.updated_at)) return;
  const proof = db.query(convertedEventSql).get(latest.event_id);
  const edge = readRelatedRelation(db, a, b);
  if (proof?.state !== 'on' || !edge || edge.role !== proof.role || edge.anchor || edge.sourceId) return;
  db.query(deleteRoleSql).run(a, b);
}

// 顺序收齐旧事件的对端可能已把同一条父子边暂移到反向槽。只移除无独立历史的临时占位。
export function reconcileConvertedSlot(
  db: ConvertedReader & SelectReader<typeof eventStateSql, 'get'> & WriteStatement<typeof deleteRoleSql>,
  a: string,
  b: string,
  role: 'child' | 'parent',
  at: number,
) {
  const other = readRelatedRelation(db, b, a);
  const reverse = readLatestRelationMemoryEvent(db, 'relation', b, a, 'related');
  if (reverse) {
    if (temporaryRemoval(db, a, b, at)) return false;
    return other?.role !== (role === 'child' ? 'parent' : 'child');
  }
  if (!other || other.role !== (role === 'child' ? 'parent' : 'child')) return true;
  if (other.anchor || other.sourceId) return false;
  const [p, q] = role === 'child' ? [a, b] : [b, a];
  const memory = readLatestRelationMemoryEvent(db, 'relation', p, q, 'memory');
  if (!memory || memory.updated_at > at || db.query(eventStateSql).get(memory.event_id)?.state !== 'on') return false;
  db.query(deleteRoleSql).run(b, a);
  return true;
}

const convertedSql = "SELECT 1 FROM relation_upgrade_v48 WHERE parent_id=? AND child_id=? AND outcome='converted'";
const eventStateSql = 'SELECT state FROM memory_events WHERE event_id=?';
const reverseRoleSql =
  "UPDATE card_relations SET parent_id=?,child_id=?,related_role=? WHERE parent_id=? AND child_id=? AND kind='related'";
// 旧父子边先到时暂占排序后的主键。后到的反向手动关联仍使用旧协议主键。
export function reserveRelatedSlot(
  db: RelationProjectionReader &
    SelectReader<typeof convertedSql | typeof eventStateSql, 'get'> &
    WriteStatement<typeof reverseRoleSql>,
  a: string,
  b: string,
  role: unknown,
) {
  if (a >= b || (role !== 'parent' && role !== 'child') || !hasDirectedRelations(db)) return;
  const prior = readRelatedRelation(db, a, b);
  if (!prior || prior.role === role || (prior.role !== 'parent' && prior.role !== 'child')) return;
  const [parent, child] = prior.role === 'child' ? [a, b] : [b, a];
  const migrated = db.query(convertedSql).get(parent, child);
  const old = readLatestRelationMemoryEvent(db, 'relation', parent, child, 'memory');
  if (!migrated && (!old || db.query(eventStateSql).get(old.event_id)?.state !== 'on')) return;
  if (readRelatedRelation(db, b, a)) throw Error('反向关联存储冲突。');
  db.query(reverseRoleSql).run(b, a, role, a, b);
}
