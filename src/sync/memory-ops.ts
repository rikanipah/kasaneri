import { createHash } from 'node:crypto';
import { t } from '../core/i18n';
import type {Anchor} from '../core/model';
import type { SyncOp } from './engine';
import {readEventIds} from './event-index';

export type MemoryDb = { query: (sql: string) => any };

export const MEMORY_EVENT_PREFIX = 'memory:';
export type MemoryScope = 'relation' | 'prerequisite';
type MemoryState = 'on' | 'off';

export type MemoryEdge = {
  scope: MemoryScope;
  a: string;
  b: string;
  state: MemoryState;
  payload: Record<string, unknown>;
};

type MemoryRow = {
  event_id: string; scope: string; a_id: string; b_id: string;
  state: string; payload: string; updated_at: number;
};

const eventId = (edge: MemoryEdge, at: number) => MEMORY_EVENT_PREFIX + createHash('sha256')
  .update(JSON.stringify([edge.scope, edge.a, edge.b, edge.state, edge.payload, at])).digest('hex');

export function recordMemoryEvent(repository: MemoryDb, edge: MemoryEdge, at = Date.now()): void {
  const last = (repository.query('SELECT MAX(updated_at) AS at FROM memory_events WHERE scope=? AND a_id=? AND b_id=?')
    .get(edge.scope, edge.a, edge.b) as { at: number | null } | undefined)?.at;
  const stamp = Math.max(at, Number(last ?? 0) + 1);
  repository.query(`INSERT OR IGNORE INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
    VALUES(?,?,?,?,?,?,?,?)`)
    .run(eventId(edge, stamp), edge.scope, edge.a, edge.b, edge.state, JSON.stringify(edge.payload), stamp, at);
}

export function saveRelatedHighlight(repository:MemoryDb,sourceId:string,targetId:string,anchor:Anchor|null):void{
  const [a,b]=[sourceId,targetId].sort();
  const encoded=anchor?JSON.stringify(anchor):null;
  const changed=repository.query(`INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor)
    VALUES(?,?,'related',?,?) ON CONFLICT(parent_id,child_id,kind)
    DO UPDATE SET source_id=excluded.source_id,anchor=excluded.anchor
    WHERE source_id IS NOT excluded.source_id OR anchor IS NOT excluded.anchor`).run(a,b,sourceId,encoded).changes;
  if(changed)recordMemoryEvent(repository,{scope:'relation',a,b,state:'on',payload:{kind:'related',sourceId,anchor}});
}

export function collectMemoryGarbage(repository: MemoryDb & {transaction<T>(callback:()=>T):T}, now = Date.now(), retentionMs = 90 * 24 * 60 * 60 * 1000): number {
  const cutoff = now - Math.max(0, retentionMs);
  return repository.transaction(()=>{
    const removed=repository.query(`DELETE FROM memory_events WHERE updated_at < ? AND EXISTS(
        SELECT 1 FROM memory_events newer
        WHERE newer.scope=memory_events.scope AND newer.a_id=memory_events.a_id AND newer.b_id=memory_events.b_id
          AND (newer.scope<>'relation' OR json_extract(newer.payload,'$.kind') IS json_extract(memory_events.payload,'$.kind'))
          AND newer.updated_at>memory_events.updated_at) RETURNING event_id`).all(cutoff) as Array<{event_id:string}>;
    const remember=repository.query('INSERT OR IGNORE INTO retired_memory_events(event_id) VALUES(?)');
    for(const {event_id} of removed)remember.run(event_id);
    return removed.length;
  });
}

function readMemoryEventIds(repository:MemoryDb,table:'memory_events'|'retired_memory_events'):string[]{
  return readEventIds(repository.query('SELECT event_id FROM '+table));
}
export function memoryEventIds(repository:MemoryDb):string[]{
  return readMemoryEventIds(repository,'memory_events');
}
export function retiredMemoryEventIds(repository:MemoryDb):string[]{
  return readMemoryEventIds(repository,'retired_memory_events');
}

export function memoryEventOps(repository: MemoryDb, ids: string[]): SyncOp[] {
  if (!ids.length) return [];
  const rows = repository.query('SELECT * FROM memory_events WHERE event_id IN(SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as MemoryRow[];
  return rows.map(row => ({
    id: String(row.event_id),
    kind: 'memory' as const,
    nodeId: String(row.a_id),
    reviewedAt: Number(row.updated_at),
    beforeState: '{}',
    afterState: JSON.stringify({ scope: row.scope, a: String(row.a_id), b: String(row.b_id),
      state: row.state, payload: JSON.parse(String(row.payload || '{}')) }),
    details: '{}',
    rating: null,
    action: String(row.scope),
    algorithmVersion: null,
    undoneAt: null,
  }));
}

function parse(edge: unknown): MemoryEdge {
  if (!edge || typeof edge !== 'object') throw Error(t('同步里的记忆关系无效。'));
  const value = edge as Partial<MemoryEdge> & { a?: unknown; b?: unknown; payload?: unknown };
  if ((value.scope !== 'relation' && value.scope !== 'prerequisite') || typeof value.a !== 'string' || !value.a ||
    typeof value.b !== 'string' || !value.b || value.a === value.b ||
    (value.state !== 'on' && value.state !== 'off'))
    throw Error(t('同步里的记忆关系无效。'));
  const payload = value.payload && typeof value.payload === 'object' ? value.payload as Record<string, unknown> : {};
  return { scope: value.scope, a: value.a, b: value.b, state: value.state, payload };
}

export function applyMemoryOp(repository: MemoryDb, op: SyncOp): 'applied' | 'skipped' {
  if(repository.query('SELECT 1 FROM retired_memory_events WHERE event_id=?').get(op.id))return 'skipped';
  let edge: MemoryEdge;
  try { edge = parse(JSON.parse(op.afterState)); } catch { return 'skipped'; }
  const at = Math.max(0, Math.floor(Number(op.reviewedAt) || 0));
  if (!at) return 'skipped';
  const known = repository.query(`SELECT MAX(updated_at) AS at FROM memory_events WHERE scope=? AND a_id=? AND b_id=?
    AND (scope<>'relation' OR json_extract(payload,'$.kind') IS ?)`)
    .get(edge.scope, edge.a, edge.b, edge.scope==='relation'?(edge.payload.kind==='related'?'related':'memory'):null) as { at: number | null } | undefined;
  if (known?.at !== null && known?.at !== undefined && at <= Number(known.at)) {
    storeReceivedMemoryEvent(repository,op,edge,at);
    return 'skipped';
  }
  try {
    if (edge.scope === 'relation') writeRelation(repository, edge);
    else writePrerequisite(repository, edge);
  } catch { return 'skipped'; }
  storeReceivedMemoryEvent(repository,op,edge,at);
  return 'applied';
}

function storeReceivedMemoryEvent(repository:MemoryDb,op:SyncOp,edge:MemoryEdge,at:number):void{
  repository.query(`INSERT OR IGNORE INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
    VALUES(?,?,?,?,?,?,?,?)`)
    .run(op.id,edge.scope,edge.a,edge.b,edge.state,JSON.stringify(edge.payload),at,Date.now());
}
function writeRelation(repository: MemoryDb, edge: MemoryEdge): void {
  const kind = edge.payload.kind === 'related' ? 'related' : 'memory';
  const [parentId, childId] = kind === 'related' ? [edge.a, edge.b].sort() : [edge.a, edge.b];
  if (edge.state === 'off') {
    repository.query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?').run(parentId, childId, kind);
    return;
  }
  if(kind==='related'&&'anchor' in edge.payload){
    const {sourceId,anchor}=edge.payload;
    if(sourceId!==parentId&&sourceId!==childId)throw Error(t('同步里的记忆关系无效。'));
    if(anchor!==null&&!validRelatedAnchor(anchor))throw Error(t('同步里的记忆关系无效。'));
    repository.query(`INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor) VALUES(?,?,'related',?,?)
      ON CONFLICT(parent_id,child_id,kind) DO UPDATE SET source_id=excluded.source_id,anchor=excluded.anchor`)
      .run(parentId,childId,sourceId,anchor===null?null:JSON.stringify(anchor));
    return;
  }
  repository.query('INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?,?,?) ON CONFLICT DO NOTHING')
    .run(parentId, childId, kind);
}

export function validRelatedAnchor(value:unknown):value is Anchor{
  if(!value||typeof value!=='object')return false;
  const anchor=value as Anchor;
  return anchor.highlight==='related'&&[anchor.quote,anchor.prefix,anchor.suffix].every(text=>typeof text==='string')&&
    (anchor.start===undefined||Number.isSafeInteger(anchor.start)&&anchor.start!>=0)&&
    (anchor.stamp===undefined||typeof anchor.stamp==='string')&&
    (anchor.section===undefined||['question','answer'].includes(anchor.section))&&
    (anchor.ranges===undefined||Array.isArray(anchor.ranges)&&anchor.ranges.every(range=>range&&
      Number.isSafeInteger(range.start)&&Number.isSafeInteger(range.end)&&range.start>=0&&range.end>=range.start));
}

function writePrerequisite(repository: MemoryDb, edge: MemoryEdge): void {
  if (edge.state === 'off') {
    repository.query('DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?').run(edge.b, edge.a);
    return;
  }
  const mode = edge.payload.mode === 'ignore' ? 'ignore' : 'require';
  const origin = edge.payload.origin === 'tree' ? 'tree' : 'manual';
  repository.query(`INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,?,?)
    ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode=excluded.mode,origin=excluded.origin`)
    .run(edge.b, edge.a, mode, origin);
}
