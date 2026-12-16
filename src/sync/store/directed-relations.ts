/** 对接旧事件中的父子方向和升级后可并存的双向关联。 */
import type { SqlQuery } from './ops-sql';
import { readRelatedRelation, readLatestRelationMemoryEvent } from './memory-sql';

export function hasDirectedRelations(db: SqlQuery) {
  return !!db
    .query("SELECT 1 FROM main.sqlite_schema WHERE name='card_relations' AND instr(sql,'directed_relations_v48')>0")
    .get();
}

export function anchorPair(db: SqlQuery, source: string, target: string): [string, string] {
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

export function relatedSlot(db: SqlQuery, id: string, target: string, role?: 'parent' | 'child' | 'sibling') {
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

export function projectLegacyRelation(
  db: SqlQuery,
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
    if (!existing)
      db.query("INSERT INTO card_relations(parent_id,child_id,kind,related_role) VALUES(?,?,'related',?)").run(
        a,
        b,
        role ?? null,
      );
    else if (!existing.role)
      db.query("UPDATE card_relations SET related_role=? WHERE parent_id=? AND child_id=? AND kind='related'").run(
        role ?? null,
        a,
        b,
      );
    return;
  }
  if (
    existing?.role !== role ||
    current ||
    db
      .query("SELECT 1 FROM relation_upgrade_v48 WHERE parent_id=? AND child_id=? AND outcome='merged'")
      .get(parent, child)
  )
    return;
  db.query("DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'").run(a, b);
}

// 旧父子边先到时暂占排序后的主键。后到的反向手动关联仍使用旧协议主键。
export function reserveRelatedSlot(db: SqlQuery, a: string, b: string, role: unknown) {
  if (a >= b || (role !== 'parent' && role !== 'child') || !hasDirectedRelations(db)) return;
  const prior = readRelatedRelation(db, a, b);
  if (!prior || prior.role === role || (prior.role !== 'parent' && prior.role !== 'child')) return;
  const [parent, child] = prior.role === 'child' ? [a, b] : [b, a];
  const migrated = db
    .query("SELECT 1 FROM relation_upgrade_v48 WHERE parent_id=? AND child_id=? AND outcome='converted'")
    .get(parent, child);
  const old = readLatestRelationMemoryEvent(db, 'relation', parent, child, 'memory');
  if (
    !migrated &&
    (!old || db.query('SELECT state FROM memory_events WHERE event_id=?').get(old.event_id)?.state !== 'on')
  )
    return;
  if (readRelatedRelation(db, b, a)) throw Error('反向关联存储冲突。');
  db.query(
    "UPDATE card_relations SET parent_id=?,child_id=?,related_role=? WHERE parent_id=? AND child_id=? AND kind='related'",
  ).run(b, a, role, a, b);
}
