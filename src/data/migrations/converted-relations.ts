/** 旧手动关联的关闭事件与升级后删除合并边完全同形。仅凭源端的转换凭据及实存边补发。 */
import { createHash } from 'node:crypto';
import type { Repository } from '../../core/model';
import { applyTemporaryRemoval, validRelatedAnchor } from '../../sync/op-reducers';

const receipt = 'convertedRelationEventsV48';
export function publishConvertedRelations(db: Repository) {
  publishMissingEvents(db);
  const repaired = 'temporaryRelationRemovalsV48';
  if (db.getSetting(repaired) === true) return;
  db.transaction(() => {
    const pairs = db
      .query(`SELECT DISTINCT a_id,b_id FROM memory_events WHERE event_id GLOB 'memory:v48:*'
      AND scope='relation' AND state='on' AND a_id<b_id`)
      .all();
    for (const pair of pairs) applyTemporaryRemoval(db, String(pair.a_id), String(pair.b_id));
    db.setSetting(repaired, true);
  });
}
function publishMissingEvents(db: Repository) {
  if (db.getSetting(receipt) === true) return;
  db.transaction(() => {
    if (db.getSetting(receipt) === true) return;
    const last = db.query(`SELECT event_id,state,updated_at FROM memory_events
      WHERE scope='relation' AND a_id=? AND b_id=? AND coalesce(json_extract(payload,'$.kind'),'memory')=?
      ORDER BY updated_at DESC,event_id DESC LIMIT 1`);
    const add = db.query(`INSERT INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
      VALUES(?,'relation',?,?,?,?,?,?)`);
    for (const row of db
      .query(`SELECT u.parent_id,u.child_id,r.source_id,r.anchor,r.related_role
      FROM relation_upgrade_v48 u LEFT JOIN card_relations r
      ON r.parent_id=min(u.parent_id,u.child_id) AND r.child_id=max(u.parent_id,u.child_id)
      AND r.kind='related'
      WHERE u.outcome='converted' AND u.conflict=0
      AND (r.parent_id IS NULL OR r.related_role=CASE WHEN u.parent_id<u.child_id THEN 'child' ELSE 'parent' END)`)
      .iterate()) {
      const parent = String(row.parent_id),
        child = String(row.child_id);
      const [a, b] = [parent, child].sort();
      const manual = last.get(a, b, 'related');
      if (manual?.state !== 'off') continue;
      const memory = last.get(parent, child, 'memory');
      const at = Number(manual.updated_at);
      if (memory?.state !== 'on' || Number(memory.updated_at) >= at || !Number.isSafeInteger(at)) continue;
      const state = row.related_role ? 'on' : 'off';
      // 已升级的库可能又删过转换后的关系。只补充删除的方向，不重发中间的开启。
      if (
        state === 'off' &&
        !db
          .query(`SELECT 1 FROM memory_events WHERE scope='relation' AND a_id=? AND b_id=?
        AND json_extract(payload,'$.kind')='related' AND state='off' AND updated_at<? LIMIT 1`)
          .get(a, b, at)
      )
        continue;
      const anchor = row.anchor ? JSON.parse(String(row.anchor)) : null;
      if (anchor && !validRelatedAnchor(anchor)) continue;
      const payload = JSON.stringify({
        kind: 'related',
        role: parent === a ? 'child' : 'parent',
        ...(row.source_id ? { sourceId: row.source_id, anchor } : {}),
      });
      // 与旧关闭同一时刻，前缀排在十六进制摘要之后。任何更晚的用户删除始终优先。
      const id =
        'memory:v48:' +
        createHash('sha256')
          .update(JSON.stringify([manual.event_id, memory.event_id, a, b, state, payload]))
          .digest('hex');
      add.run(id, a, b, state, payload, at, Date.now());
    }
    db.setSetting(receipt, true);
  });
}
