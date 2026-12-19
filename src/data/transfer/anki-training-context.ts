/** 将 Anki 原始历史中的初学分段与重置边界压缩为可同步的训练上下文。 */
import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import type { Repository } from '../database';

type RawRow = {
  source_key: string;
  card_id: string;
  node_id?: unknown;
  review_id?: unknown;
  raw?: unknown;
};

type ReviewRow = {
  event_id?: unknown;
  node_id?: unknown;
  details?: unknown;
};

type AnkiEvent = {
  cid: number;
  id: number;
  type: number;
  ease: number;
  factor: number;
};

type ParsedAnki = {
  cid?: unknown;
  id?: unknown;
  type?: unknown;
  ease?: unknown;
  factor?: unknown;
};

type ParsedDetails = {
  sourceKey?: string;
  anki?: unknown;
  training?: unknown;
};

type ParsedTraining = {
  reset?: { id?: number };
  segmentStart?: unknown;
};

export type AnkiTrainingContext = {
  segmentStart: number | null;
  reset?: AnkiEvent;
};

const CONTEXT_KEY = 'ankiTrainingContextV1';
const rawRowsSql = `SELECT node_id,source_key,card_id,review_id,raw FROM anki_review_log
  WHERE node_id IN(SELECT value FROM json_each(?))
  ORDER BY node_id,reviewed_at,review_id`;
const reviewRowsSql = `SELECT event_id,node_id,details FROM review_log
  WHERE node_id IN(SELECT value FROM json_each(?)) AND algorithm_version='anki:historical'
  ORDER BY node_id,reviewed_at DESC,event_id DESC`;
const updateDetailsSql = 'UPDATE review_log SET details=? WHERE event_id=?';
const streamCheckSql = "SELECT 1 FROM sync_op_stream WHERE event_id=? AND kind='review'";
const touchDeleteSql = "DELETE FROM sync_op_stream WHERE event_id=? AND kind='review'";
const touchInsertSql = "INSERT INTO sync_op_stream(kind,event_id) VALUES('review',?)";
const distinctNodesSql = 'SELECT DISTINCT node_id FROM anki_review_log WHERE node_id IS NOT NULL';

export type AnkiTrainingContextQuery =
  | typeof rawRowsSql
  | typeof reviewRowsSql
  | typeof updateDetailsSql
  | typeof streamCheckSql
  | typeof touchDeleteSql
  | typeof touchInsertSql;

export type AnkiTrainingContextTarget = {
  query(sql: AnkiTrainingContextQuery): Pick<StatementSync, 'all' | 'get' | 'run'>;
};

function parseAnkiEvent(value: unknown): AnkiEvent | null {
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = parsed as ParsedAnki;
  const id = Number(row.id);
  const type = Number(row.type);
  const ease = Number(row.ease);
  const factor = Number(row.factor);
  if (![id, type, ease, factor].every(Number.isFinite) || id <= 0) return null;
  return { id, cid: Number(row.cid), type, ease, factor };
}

function segmentStart(events: AnkiEvent[]): number | null {
  const unique = new Map<number, AnkiEvent>();
  for (const event of events) unique.set(event.id, event);
  const inputs = Array.from(unique.values())
    .sort((a, b) => a.id - b.id)
    .filter(event => !(event.type === 3 && event.factor === 0));
  let first = -1;
  for (let index = 0; index < inputs.length; index++) {
    const event = inputs[index];
    if (event.type === 4 && event.ease === 0 && event.factor === 0) first = -1;
    if (
      event.type === 0 &&
      event.ease >= 1 &&
      event.ease <= 4 &&
      (inputs[index - 1]?.type !== 0 || inputs[index - 1]?.ease === 0)
    )
      first = index;
  }
  return first >= 0 ? inputs[first].id : null;
}

function eligibleCarrier(details: ParsedDetails): boolean {
  const anki = details.anki;
  if (!anki || typeof anki !== 'object' || Array.isArray(anki)) return false;
  const type = Number((anki as ParsedAnki).type);
  const factor = Number((anki as ParsedAnki).factor);
  return type !== 4 && type !== 5 && !(type === 3 && factor === 0);
}

function sameContext(value: unknown, next: AnkiTrainingContext): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const current = value as ParsedTraining;
  return current.segmentStart === next.segmentStart && current.reset?.id === next.reset?.id;
}

/** 从已落盘的原始日志重算指定卡片的训练分段，并只改写最新有效 Anki 评分事件的上下文。 */
export function annotateAnkiTrainingContext(repository: AnkiTrainingContextTarget, nodeIds: string[]): number {
  const ids = [...new Set(nodeIds.map(String).filter(Boolean))];
  if (!ids.length) return 0;
  const payload = JSON.stringify(ids);
  const rawRows = repository.query(rawRowsSql).all(payload) as RawRow[];
  const grouped = new Map<string, AnkiEvent[]>();
  for (const row of rawRows) {
    const nodeId = String(row.node_id ?? '');
    const event = parseAnkiEvent(row.raw);
    if (!nodeId || !event || String(event.id) !== row.review_id || String(event.cid) !== row.card_id) continue;
    const key = JSON.stringify([nodeId, row.source_key, event.cid]);
    const list = grouped.get(key) || [];
    list.push(event);
    grouped.set(key, list);
  }
  if (!grouped.size) return 0;

  const reviewRows = repository.query(reviewRowsSql).all(payload) as ReviewRow[];
  const seen = new Set<string>();
  const update = repository.query(updateDetailsSql);
  const inStream = repository.query(streamCheckSql);
  const touchDelete = repository.query(touchDeleteSql);
  const touchInsert = repository.query(touchInsertSql);
  let changed = 0;
  for (const row of reviewRows) {
    const nodeId = String(row.node_id ?? '');
    if (!nodeId || seen.has(nodeId)) continue;
    let details: ParsedDetails;
    try {
      const parsed = JSON.parse(String(row.details || '{}'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      details = parsed as ParsedDetails;
    } catch {
      continue;
    }
    if (!eligibleCarrier(details)) continue;
    seen.add(nodeId);
    const carrier = parseAnkiEvent(details.anki);
    if (!carrier) continue;
    const events = grouped.get(JSON.stringify([nodeId, details.sourceKey, carrier.cid]));
    if (!events) continue;
    const next: AnkiTrainingContext = { segmentStart: segmentStart(events) };
    if (next.segmentStart === null) {
      for (const event of events) {
        if (event.id > carrier.id && event.type === 4 && event.ease === 0 && event.factor === 0) next.reset = event;
      }
    }
    if (sameContext(details.training, next)) continue;
    update.run(JSON.stringify({ ...details, training: next }), String(row.event_id));
    if (inStream.get(String(row.event_id))) {
      touchDelete.run(String(row.event_id));
      touchInsert.run(String(row.event_id));
    }
    changed++;
  }
  return changed;
}

/** 旧库首次升级时从仍在的原始 Anki 日志回填一次；已有同步事件会按需重新排队。 */
export function migrateAnkiTrainingContext(repository: Repository): void {
  if (repository.getSetting(CONTEXT_KEY) === true) return;
  repository.transaction(() => {
    if (repository.getSetting(CONTEXT_KEY) === true) return;
    const rows = repository.query(distinctNodesSql).all() as Array<{ node_id?: SQLOutputValue }>;
    annotateAnkiTrainingContext(
      repository,
      rows.map(row => String(row.node_id ?? '')),
    );
    repository.setSetting(CONTEXT_KEY, true);
  });
}
