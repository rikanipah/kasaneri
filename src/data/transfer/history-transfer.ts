/** 在同一事务中逐条迁移阅读、复习及操作快照，并按卡片时间登记可同步事实。 */
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { t } from '../../core/i18n';
import { studyChangePrefix, studyChangeSession } from '../../sync/op-reducers';
import type { Repository } from '../database';
import { mappedNode, type TransferLookup, type TransferNodes } from './relation-transfer';
import { mergedEventId, mergedReviewState, requireId, reviewLogWriter } from './review-log-transfer';

type Row = Record<string, SQLOutputValue>;
type Merge = {
  nodes: TransferLookup;
  containerId: string;
  decks: TransferLookup;
  aliases: ReadonlyMap<string, string>;
};
type Scope = Extract<TransferNodes, { selectedIds: string }> | Merge;
type Snapshot = {
  node_id?: string;
  folder_id?: string;
  review_deck_id?: string;
  state?: string;
  algorithm_version?: string;
  _push?: Snapshot;
  _buried?: Array<{ id: string }>;
  review?: Snapshot;
  schedule?: string;
  details?: string;
  target?: { id?: string; kind?: string };
  action?: string;
};
const againPrefix = 'again-children:';

function exists(db: DatabaseSync, table: string) {
  return !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name=? AND type='table'").get(table);
}

export function historySource(main: DatabaseSync, history: DatabaseSync | null): DatabaseSync {
  const split = Number(main.prepare('PRAGMA user_version').get()?.user_version) >= 45;
  const tables = ['review_log', 'study_operations', 'reading_log', 'anki_review_log'];
  if (history && (split || exists(history, 'review_log'))) {
    if (tables.some(table => !exists(history, table) || exists(main, table))) throw Error(t('资料库完整性校验失败。'));
    return history;
  }
  if (split && !exists(main, 'review_log')) throw Error(t('快照缺少历史日志库文件。'));
  return main;
}

export function transferReadingState(target: Repository, source: DatabaseSync, scope: TransferNodes): void {
  if (!exists(source, 'reading_state')) return;
  const fields =
    'node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,reading_position,postponed_at,buried_until,folder_id,eligible';
  const selected = 'selectedIds' in scope;
  const sql =
    (exists(source, 'settings')
      ? `SELECT s.*, o.value AS origin, p.value AS pending FROM reading_state s
        LEFT JOIN settings o ON o.key='todoOrigin:'||s.node_id
        LEFT JOIN settings p ON p.key='readingPendingGrade:'||s.node_id`
      : 'SELECT * FROM reading_state') + (selected ? ' WHERE node_id IN (SELECT value FROM json_each(?))' : '');
  const write = target.query('INSERT INTO reading_state(' + fields + ') VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  const save = target.query('INSERT INTO settings(key,value) VALUES(?,?)');
  for (const r of source.prepare(sql).iterate(...(selected ? [scope.selectedIds] : []))) {
    const id = mappedNode(scope, r.node_id);
    if (!id || (!selected && id === scope.containerId)) continue;
    // 逐卡起点和待评价状态属于既有排程，不能随全局参数选择丢失。
    if (r.origin != null) save.run('todoOrigin:' + id, r.origin);
    if (r.pending != null) {
      const pending = JSON.parse(String(r.pending));
      if (typeof pending?.childId === 'string') pending.childId = mappedNode(scope, pending.childId) ?? null;
      save.run('readingPendingGrade:' + id, JSON.stringify(pending));
    }
    const folder = mappedNode(scope, r.folder_id) ?? (selected ? 'folder:unfiled' : scope.containerId);
    write.run(
      id,
      r.due_at,
      r.interval_ms,
      r.reps,
      r.last_read_at,
      r.enabled,
      r.revision,
      r.reading_position,
      r.postponed_at,
      r.buried_until,
      folder,
      r.eligible,
    );
  }
}

function object(raw: string): Snapshot | undefined {
  try {
    const parsed: Snapshot = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return;
  }
}

function snapshot(raw: string, from: string, to: string, scope: Scope, kind: string, after: boolean): string {
  const merge = 'nodes' in scope ? scope : undefined;
  if (!merge && (kind !== 'fsrs' || after)) return raw;
  if (kind !== 'reading' && kind !== 'fsrs' && kind !== 'schedule') return raw;
  const data = object(raw);
  if (!data) return raw;
  if (kind === 'schedule' && merge) {
    if (!after) {
      if (!data.review || typeof data.review.state !== 'string') return raw;
      const prior = data.review.state;
      data.review.state = mergedReviewState(prior, String(data.review.algorithm_version), from, to);
      return data.review.state === prior ? raw : JSON.stringify(data);
    }
    if (typeof data.schedule !== 'string' || typeof data.details !== 'string') return raw;
    const details = object(data.details);
    const schedule = snapshot(data.schedule, from, to, scope, kind, false);
    const target = details?.target;
    if (
      (details?.action === 'undo' || details?.action === 'snapshot') &&
      target &&
      (target.kind === 'fsrs' || target.kind === 'reading') &&
      typeof target.id === 'string'
    ) {
      target.id = mergedEventId(merge.containerId, target.id);
      data.details = JSON.stringify(details);
    } else if (schedule === data.schedule) return raw;
    data.schedule = schedule;
    return JSON.stringify(data);
  }
  let changed = false;
  if (merge) {
    for (const item of [data, data._push]) {
      if (!item || item.node_id !== from) continue;
      item.node_id = to;
      if (typeof item.folder_id === 'string') item.folder_id = merge.nodes.get(item.folder_id) ?? merge.containerId;
      if (typeof item.review_deck_id === 'string')
        item.review_deck_id = merge.decks.get(item.review_deck_id) ?? item.review_deck_id;
      if (typeof item.state === 'string')
        item.state = mergedReviewState(item.state, String(item.algorithm_version), from, to);
      changed = true;
    }
  }
  if (kind === 'fsrs' && Array.isArray(data._buried)) {
    const kept = data._buried.flatMap(item => {
      if (!item || typeof item.id !== 'string') return [item];
      const id = mappedNode(scope, item.id);
      if (id !== item.id) changed = true;
      return id ? [{ ...item, id }] : [];
    });
    if (changed) data._buried = kept;
  }
  return changed ? JSON.stringify(data) : raw;
}

function writeLearning(target: Repository, scope: Scope) {
  const merge = 'nodes' in scope ? scope : undefined;
  const read = target.query(
    'INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES(?,?,?,?,?,?,?)',
  );
  const study = target.query(
    'INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state,undone_at) VALUES(?,?,?,?,?,?,?,?)',
  );
  return (r: Row, reading: boolean) => {
    const source = String(r.node_id);
    const id = mappedNode(scope, source);
    if (!id || id === merge?.containerId) return;
    const original = requireId(r.event_id);
    const change = !reading && r.session_id === studyChangeSession;
    if (change && (r.kind !== 'schedule' || !original.startsWith(studyChangePrefix)))
      throw Error(t('资料库文件结构损坏。'));
    const event = merge ? (change ? studyChangePrefix : '') + mergedEventId(merge.containerId, original) : original;
    const kind = reading ? 'reading' : String(r.kind);
    const before = snapshot(String(r.before_state), source, id, scope, kind, false);
    const after = snapshot(String(r.after_state), source, id, scope, kind, true);
    if (reading) {
      read.run(event, id, r.reviewed_at, r.action, before, after, r.undone_at);
      target.sync.appendSyncOp('reading', event);
    } else {
      let session = requireId(r.session_id);
      if (merge && !change && (kind === 'reading' || kind === 'fsrs')) {
        session = session.startsWith(againPrefix)
          ? againPrefix + mergedEventId(merge.containerId, session.slice(againPrefix.length))
          : 'session:' + mergedEventId(merge.containerId, session);
      }
      study.run(event, session, id, kind, r.reviewed_at, before, after, r.undone_at);
      if (change) target.sync.appendSyncOp('study', event);
    }
  };
}

/** 增量流以事件编号唯一；只允许同一卡的评分或阅读与自己的撤销快照共用编号。 */
function checkEvents(history: DatabaseSync, scope: Scope, has: (name: string) => boolean): void {
  const selected = 'selectedIds' in scope;
  const schema = selected ? 'hist.' : '';
  const filter = selected ? ' AND a.node_id IN (SELECT value FROM json_each(?))' : '';
  const pairs: string[] = [];
  const pair = (left: string, right: string, conflict: string) => {
    if (!has(left) || !has(right)) return;
    const check = (a: string, b: string) =>
      pairs.push(`SELECT 1 FROM ${schema}${a} a WHERE 1${filter}
        AND EXISTS(SELECT 1 FROM ${schema}${b} b WHERE b.event_id=a.event_id AND (${conflict}))`);
    check(left, right);
    if (selected) check(right, left);
  };
  pair('review_log', 'reading_log', '1');
  for (const [table, wrong] of [
    ['review_log', 'reading'],
    ['reading_log', 'fsrs'],
  ]) {
    pair(table, 'study_operations', `a.node_id<>b.node_id OR kind IN ('${wrong}','schedule')`);
  }
  if (
    pairs.length &&
    history.prepare(pairs.join(' UNION ALL ') + ' LIMIT 1').get(...(selected ? pairs.map(() => scope.selectedIds) : []))
  )
    throw Error(t('资料库完整性校验失败。'));
}

export function transferHistory(target: Repository, history: DatabaseSync, scope: Scope): number {
  const selected = 'selectedIds' in scope;
  const schema = selected ? 'hist.' : '';
  const filter = selected ? ' AND node_id IN (SELECT value FROM json_each(?))' : '';
  const has = (name: string) => selected || exists(history, name);
  checkEvents(history, scope, has);
  const facts: string[] = [];
  // 驱动读取文本遇空字符可能截断，标识必须在投影时拒绝而不是合并到另一条记录。
  const common =
    'CASE WHEN instr(event_id,char(0))=0 THEN event_id END AS event_id,node_id,reviewed_at,before_state,after_state,undone_at';
  if (has('review_log'))
    facts.push(`SELECT ${common},'review' AS fact,rating,algorithm_version,details,NULL AS action,NULL AS session_id,NULL AS kind,
    1 AS priority,rowid AS sequence FROM ${schema}review_log WHERE 1${filter}`);
  if (has('reading_log'))
    facts.push(`SELECT ${common},'reading' AS fact,NULL AS rating,NULL AS algorithm_version,NULL AS details,action,NULL AS session_id,NULL AS kind,
    1 AS priority,rowid AS sequence FROM ${schema}reading_log WHERE 1${filter}`);
  const operations = has('study_operations');
  if (operations)
    facts.push(`SELECT ${common},'study' AS fact,NULL AS rating,NULL AS algorithm_version,NULL AS details,NULL AS action,session_id,kind,
    CASE WHEN json_valid(after_state) THEN CASE WHEN json_valid(json_extract(after_state,'$.details')) THEN
      CASE WHEN json_extract(json_extract(after_state,'$.details'),'$.action')='queue' THEN 0 ELSE 2 END ELSE 2 END ELSE 2 END AS priority,
    rowid AS sequence FROM ${schema}study_operations WHERE session_id='${studyChangeSession}'${filter}`);
  if (!facts.length) return 0;
  const sql = facts.join(' UNION ALL ') + ' ORDER BY node_id,reviewed_at,priority,sequence';
  const review = reviewLogWriter(target, scope);
  const learning = writeLearning(target, scope);
  let reviews = 0;
  for (const r of history.prepare(sql).iterate(...(selected ? facts.map(() => scope.selectedIds) : []))) {
    if (r.fact === 'review') reviews += review(r);
    else learning(r, r.fact === 'reading');
  }
  if (operations) {
    const local = `SELECT ${common},CASE WHEN instr(session_id,char(0))=0 THEN session_id END AS session_id,kind
      FROM ${schema}study_operations WHERE session_id<>'${studyChangeSession}'${filter}`;
    for (const r of history.prepare(local).iterate(...(selected ? [scope.selectedIds] : []))) learning(r, false);
  }
  return reviews;
}
