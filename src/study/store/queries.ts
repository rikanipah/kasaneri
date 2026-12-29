/** 学习域只读 SQL 查询集合，收拢卡片状态、位置、难点计数与筛选抽卡。 */
import { createHash } from 'node:crypto';
import { DEFAULT_REVIEW_DECK_ID, isReviewDeckId } from '../../core/model';
import type { StatisticsReader } from './analytics-sql';
import type { StatementSync } from 'node:sqlite';
import { deckScopeOn, inReviewDeck } from './deck-scope';
import {
  type CardLocationRecord,
  type FilteredClozeFilter,
  type RawReadingStateRow,
  type RawReviewCardRow,
  type ReadingStateRecord,
  type ReviewCardRecord,
  toReadingStateRecord,
  toReviewCardRecord,
} from './records';

// 只暴露实际读取方法。语句和调用者共用同一个字面量，避免权限声明与查询漂移。
type Reader<Sql extends string, Method extends 'get' | 'all' | 'iterate' = 'get'> = {
  readonly query: (sql: Sql) => Pick<StatementSync, Method>;
};

const reviewRowSql = 'SELECT * FROM review_cards WHERE node_id=?';
export function getRawReviewCardRow(repository: Reader<typeof reviewRowSql>, id: string): RawReviewCardRow | undefined {
  return repository.query(reviewRowSql).get(id) as RawReviewCardRow | undefined;
}

const readingRowSql = 'SELECT * FROM reading_state WHERE node_id=?';
export function getRawReadingStateRow(
  repository: Reader<typeof readingRowSql>,
  id: string,
): RawReadingStateRow | undefined {
  return repository.query(readingRowSql).get(id) as RawReadingStateRow | undefined;
}

export function getReviewCard(repository: Reader<typeof reviewRowSql>, id: string): ReviewCardRecord | undefined {
  const row = getRawReviewCardRow(repository, id);
  return row ? toReviewCardRecord(row) : undefined;
}

export function getReadingState(repository: Reader<typeof readingRowSql>, id: string): ReadingStateRecord | undefined {
  const row = getRawReadingStateRow(repository, id);
  return row ? toReadingStateRecord(row) : undefined;
}

const deckIdSql = 'SELECT review_deck_id FROM review_cards WHERE node_id=?';
export function getReviewDeckId(repository: Reader<typeof deckIdSql>, id: string): string {
  const row = repository.query(deckIdSql).get(id) as { review_deck_id?: string | null } | undefined;
  return String(row?.review_deck_id ?? DEFAULT_REVIEW_DECK_ID);
}

const enabledSql = 'SELECT enabled FROM review_cards WHERE node_id=?';
export function isReviewCardEnabled(repository: Reader<typeof enabledSql>, id: string): boolean {
  const row = repository.query(enabledSql).get(id) as { enabled?: number } | undefined;
  return Boolean(row?.enabled);
}

const studyReadySql = "SELECT 1 FROM nodes WHERE id=? AND deleted_at IS NULL AND kind='cloze'";
export function isNodeStudyReady(repository: Reader<typeof studyReadySql>, id: string): boolean {
  return Boolean(repository.query(studyReadySql).get(id));
}

const pushReadySql = "SELECT 1 FROM nodes WHERE id=? AND deleted_at IS NULL AND kind<>'folder'";
export function isNodePushReady(repository: Reader<typeof pushReadySql>, id: string): boolean {
  return Boolean(repository.query(pushReadySql).get(id));
}

const leechTagSql = "SELECT 1 FROM node_tags WHERE node_id=? AND tag='leech'";
export function hasLeechTag(repository: Reader<typeof leechTagSql>, id: string): boolean {
  return Boolean(repository.query(leechTagSql).get(id));
}

const lapsesSql = 'SELECT count(*) n FROM review_log WHERE node_id=? AND rating=1 AND undone_at IS NULL';
export function countActiveLapses(repository: Reader<typeof lapsesSql>, id: string): number {
  const row = repository.query(lapsesSql).get(id) as { n?: number } | undefined;
  return Number(row?.n || 0);
}

const locationSql = `SELECT n.folder_id AS folderId,r.review_deck_id AS reviewDeckId FROM nodes n
       LEFT JOIN review_cards r ON r.node_id=n.id AND n.kind='cloze' WHERE n.id=?`;
export function queryCardLocation(repository: Reader<typeof locationSql>, id: string): CardLocationRecord | undefined {
  return repository.query(locationSql).get(id) as CardLocationRecord | undefined;
}

function filteredClozeSql(conditions: string[]) {
  return `SELECT n.id
       FROM nodes n
       JOIN review_cards r ON r.node_id=n.id
       WHERE ${conditions.join(' AND ')}
       ORDER BY r.lapses DESC, r.due_at ASC, n.position ASC
       LIMIT ?` as const;
}

export function queryFilteredClozeIds(
  repository: Reader<ReturnType<typeof filteredClozeSql>, 'all'>,
  filter: FilteredClozeFilter,
  now: number,
): string[] {
  const limit = Math.max(1, Math.min(500, Math.floor(Number(filter.limit) || 50)));
  const conditions = ['n.deleted_at IS NULL', "n.kind='cloze'", 'r.enabled=1'];
  const args: Array<string | number> = [];
  if (filter.tag?.trim()) {
    conditions.push('EXISTS (SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag=?)');
    args.push(filter.tag.trim());
  }
  if (filter.deckId && isReviewDeckId(filter.deckId)) {
    conditions.push(inReviewDeck);
    args.push(filter.deckId);
  }
  if (filter.onlyDue) {
    conditions.push('r.due_at<=?');
    args.push(now);
  }
  if (filter.onlyLapsed) {
    conditions.push('r.lapses>0');
  }
  const rows = repository.query(filteredClozeSql(conditions)).all(...args, limit) as Array<{ id: string }>;
  return rows.map(row => String(row.id));
}

export function inStudyTransaction(repository: Pick<StatisticsReader, 'db'>): boolean {
  return repository.db.isTransaction;
}

// 同连接写入与其他连接提交分别由两个计数器反映。
const stampSql = 'SELECT total_changes() AS writes, data_version AS version FROM pragma_data_version';
export function loadBalanceStamp(repository: Reader<typeof stampSql>): string {
  const row = repository.query(stampSql).get()!;
  return row.writes + ':' + row.version;
}

// 训练数据位于独立的历史库。只看主库无法发现其他连接提交的评分变化。
export function optimizationStamp(repository: Reader<typeof stampSql | 'PRAGMA hist.data_version'>): string {
  return loadBalanceStamp(repository) + ':' + repository.query('PRAGMA hist.data_version').get()?.data_version;
}

// 持久计划跨进程复验。只覆盖影响训练、排程及关联负载的输入，排除本地断点自身。
const digestQueries = [
  "SELECT value FROM settings WHERE key='studySettings'",
  'SELECT folder_id,overrides FROM deck_settings ORDER BY folder_id',
  'SELECT id,parent_id,deleted_at FROM review_decks ORDER BY id',
  'SELECT r.node_id,r.review_deck_id,r.enabled,r.eligible,r.stage,r.state,r.algorithm_version,r.due_at,n.kind,n.deleted_at FROM review_cards r LEFT JOIN nodes n ON n.id=r.node_id ORDER BY r.node_id',
  'SELECT parent_id,child_id FROM card_relations ORDER BY parent_id,child_id',
  'SELECT event_id,node_id,CAST(reviewed_at AS TEXT) AS at,rating,before_state,after_state,details,undone_at FROM review_log ORDER BY rowid',
] as const;
export function batchScheduleDigest(repository: Reader<(typeof digestQueries)[number], 'iterate'>): string {
  const hash = createHash('sha256');
  for (const sql of digestQueries) {
    hash.update(sql);
    for (const row of repository.query(sql).iterate()) hash.update(JSON.stringify(row)).update('\n');
  }
  return hash.digest('hex');
}

const dependentsSql = 'SELECT 1 FROM card_dependency_overrides WHERE prerequisite_id=? LIMIT 1';
export function hasPrerequisiteDependents(repository: Reader<typeof dependentsSql>, nodeId: string): boolean {
  return Boolean(repository.query(dependentsSql).get(nodeId));
}

const nextReviewSql =
  'SELECT r.due_at AS dueAt FROM review_cards r WHERE r.enabled=1 AND r.eligible=1 AND r.due_at>? ORDER BY r.due_at ASC LIMIT 1';
const nextLearningSql =
  'SELECT r.due_at AS dueAt FROM review_cards r WHERE r.enabled=1 AND r.eligible=1 AND r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at>? ORDER BY r.due_at ASC LIMIT 1';
const buriedReviewSql =
  "SELECT MIN(r.buried_until) AS dueAt FROM node_tags t JOIN review_cards r ON r.node_id=t.node_id WHERE t.tag='buried' AND r.enabled=1 AND r.eligible=1 AND COALESCE(r.buried_until,0)>?";
export function queryNextReviewBoundary(
  repository: Reader<typeof nextReviewSql | typeof nextLearningSql | typeof buriedTagSql | typeof buriedReviewSql>,
  now: number,
  horizon: number,
): number {
  let next = Infinity;
  const dueRow = repository.query(nextReviewSql).get(now) as { dueAt?: number } | undefined;
  if (dueRow?.dueAt !== undefined && Number(dueRow.dueAt) < next) next = Number(dueRow.dueAt);
  const learnAhead = Math.max(0, horizon - now);
  if (learnAhead > 0) {
    const intraRow = repository.query(nextLearningSql).get(horizon) as { dueAt?: number } | undefined;
    if (intraRow?.dueAt !== undefined) {
      const boundary = Number(intraRow.dueAt) - learnAhead;
      if (boundary < next) next = boundary;
    }
  }
  if (repository.query(buriedTagSql).get()) {
    const buriedRow = repository.query(buriedReviewSql).get(now) as { dueAt?: number | null } | undefined;
    if (buriedRow?.dueAt != null && Number(buriedRow.dueAt) < next) next = Number(buriedRow.dueAt);
  }
  return next;
}

const nextReadingSql =
  'SELECT s.due_at AS dueAt FROM reading_state s WHERE s.enabled=1 AND s.eligible=1 AND s.due_at>? ORDER BY s.due_at ASC LIMIT 1';
const buriedTagSql = "SELECT 1 FROM node_tags WHERE tag='buried' LIMIT 1";
const buriedReadingSql =
  "SELECT MIN(s.buried_until) AS dueAt FROM node_tags t JOIN reading_state s ON s.node_id=t.node_id WHERE t.tag='buried' AND s.enabled=1 AND s.eligible=1 AND COALESCE(s.buried_until,0)>?";
export function queryNextReadingBoundary(
  repository: Reader<typeof nextReadingSql | typeof buriedTagSql | typeof buriedReadingSql>,
  now: number,
): number {
  let next = Infinity;
  const dueRow = repository.query(nextReadingSql).get(now) as { dueAt?: number } | undefined;
  if (dueRow?.dueAt !== undefined && Number(dueRow.dueAt) < next) next = Number(dueRow.dueAt);
  if (repository.query(buriedTagSql).get()) {
    const buriedRow = repository.query(buriedReadingSql).get(now) as { dueAt?: number | null } | undefined;
    if (buriedRow?.dueAt != null && Number(buriedRow.dueAt) < next) next = Number(buriedRow.dueAt);
  }
  return next;
}

const loadSql = `SELECT r.review_deck_id AS deckId,r.due_at AS dueAt,count(*) AS count
       FROM review_cards r
       WHERE r.enabled=1 AND r.eligible=1 AND r.stage=2 AND r.due_at>=? AND r.due_at<?
       GROUP BY r.review_deck_id,r.due_at`;
export function queryLoadBalanceCounts(
  repository: Reader<typeof loadSql, 'iterate'>,
  dayStart: number,
  endMs: number,
): Iterable<{ deckId: string; dueAt: number; count: number }> {
  return repository.query(loadSql).iterate(dayStart, endMs) as Iterable<{
    deckId: string;
    dueAt: number;
    count: number;
  }>;
}

/** 仅扫描已合并且互不相交的候选窗口，避免为每个远期间隔单独执行查询。 */
const batchLoadSql = `WITH windows(lo,hi) AS MATERIALIZED (
      SELECT json_extract(value,'$.from'),json_extract(value,'$.to') FROM json_each(?)
    )
    SELECT r.review_deck_id AS deckId,r.due_at AS dueAt,count(*) AS count
    FROM windows w CROSS JOIN review_cards r
    WHERE r.enabled=1 AND r.eligible=1 AND r.stage=2 AND r.due_at>=w.lo AND r.due_at<w.hi
    GROUP BY r.review_deck_id,r.due_at`;
export function* queryBatchLoadCounts(
  repository: Reader<typeof batchLoadSql, 'iterate'>,
  ranges: readonly { from: number; to: number }[],
) {
  if (!ranges.length) return;
  const rows = repository.query(batchLoadSql);
  yield* rows.iterate(JSON.stringify(ranges)) as Iterable<{ deckId: string; dueAt: number; count: number }>;
}

/** 按页双向取关联，UNION 与单卡查询一样按邻卡去重。先不按旧到期日过滤，本批新日期可能移入窗口。 */
const relatedSql = `WITH cards(id) AS MATERIALIZED (SELECT value FROM json_each(?)),
    edges(owner,id) AS (
      SELECT c.id,e.child_id FROM cards c CROSS JOIN card_relations e WHERE e.parent_id=c.id
      UNION
      SELECT c.id,e.parent_id FROM cards c CROSS JOIN card_relations e WHERE e.child_id=c.id
      UNION SELECT c.id,n.parent_id FROM cards c CROSS JOIN nodes n WHERE n.id=c.id AND n.deleted_at IS NULL
      UNION SELECT c.id,n.id FROM cards c CROSS JOIN nodes n WHERE n.parent_id=c.id AND n.deleted_at IS NULL
      UNION SELECT c.id,p.prerequisite_id FROM cards c CROSS JOIN card_dependency_overrides p WHERE p.dependent_id=c.id AND p.mode='require'
      UNION SELECT c.id,p.dependent_id FROM cards c CROSS JOIN card_dependency_overrides p WHERE p.prerequisite_id=c.id AND p.mode='require'
    )
    SELECT e.owner,r.node_id AS id,r.due_at AS dueAt
    FROM edges e CROSS JOIN review_cards r
    WHERE r.node_id=e.id AND r.enabled=1 AND r.eligible=1 AND r.stage=2`;
export function queryBatchRelated(repository: Reader<typeof relatedSql, 'iterate'>, ids: string[]) {
  const result = new Map<string, { id: string; dueAt: number }[]>();
  if (!ids.length) return result;
  const rows = repository.query(relatedSql);
  for (const { owner, id, dueAt } of rows.iterate(JSON.stringify(ids)) as Iterable<{
    owner: string;
    id: string;
    dueAt: number;
  }>) {
    let group = result.get(owner);
    if (!group) result.set(owner, (group = []));
    group.push({ id, dueAt });
  }
  return result;
}

function relatedOffsetsSql(planned: boolean) {
  return `SELECT r.due_at AS dueAt,r.node_id AS id
       FROM review_cards r
       WHERE r.enabled=1 AND r.eligible=1 AND r.stage=2 ${planned ? '' : 'AND r.due_at>=? AND r.due_at<?'}
         AND r.node_id IN (
           SELECT child_id FROM card_relations WHERE parent_id=?
           UNION
           SELECT parent_id FROM card_relations WHERE child_id=?
           UNION SELECT parent_id FROM nodes WHERE id=? AND deleted_at IS NULL
           UNION SELECT id FROM nodes WHERE parent_id=? AND deleted_at IS NULL
           UNION SELECT prerequisite_id FROM card_dependency_overrides WHERE dependent_id=? AND mode='require'
           UNION SELECT dependent_id FROM card_dependency_overrides WHERE prerequisite_id=? AND mode='require'
         )` as const;
}

export function queryRelatedDueOffsets(
  repository: Reader<ReturnType<typeof relatedOffsetsSql>, 'all'>,
  nodeId: string,
  startMs: number,
  endMs: number,
  pending?: ReadonlySet<string>,
  planned?: ReadonlyMap<string, number>,
  related?: readonly { id: string; dueAt: number }[],
): number[] {
  const rows =
    related ??
    (repository
      .query(relatedOffsetsSql(Boolean(planned)))
      .all(...(planned ? [] : [startMs, endMs]), nodeId, nodeId, nodeId, nodeId, nodeId, nodeId) as Array<{
      dueAt: number;
      id: string;
    }>);
  // 已定关联卡可能从窗口外移入。只读计划须先覆盖旧日期，再按窗口筛选。
  return rows
    .filter(row => !pending?.has(row.id))
    .map(row => planned?.get(row.id) ?? Number(row.dueAt))
    .filter(due => due >= startMs && due < endMs);
}

export function nextReadingDueAt(
  repository: Reader<
    | `SELECT s.due_at FROM reading_state s${string}ORDER BY s.due_at ASC LIMIT 1`
    | `WITH candidates AS (
         SELECT s.enabled,s.eligible,s.due_at,s.buried_until,s.folder_id FROM reading_state s${string}ELSE hit END AS due_at FROM probe`
  >,
  folderId: string | null,
): number | null {
  const readScope = deckScopeOn('s.folder_id', folderId);
  // 普通项到期不早于全库最小搁置时间；旧库若有 NULL 则退到最小到期时间。
  // likely 只提示计划器按时间范围找首项，不强制依赖某一索引。
  const minDue = repository
    .query(
      `SELECT s.due_at FROM reading_state s
       WHERE likely(s.enabled=1) AND s.eligible=1
         AND s.due_at>=COALESCE((SELECT buried_until FROM reading_state ORDER BY buried_until LIMIT 1),
                               (SELECT MIN(due_at) FROM reading_state WHERE enabled=1))
         AND COALESCE(s.buried_until,0)<=s.due_at ${readScope.filter}
       ORDER BY s.due_at ASC LIMIT 1`,
    )
    .get(...readScope.args) as { due_at: number } | undefined;
  const d1 = minDue?.due_at ? Number(minDue.due_at) : null;

  // 先截取有界索引前缀再筛选，避免停用项逐行回表。目录过滤更容易落空，给它稍大的窗口。
  const probeSize = folderId ? 64 : 16;
  const upper = d1 === null ? [] : [d1];
  // 前缀满且无匹配时，按有效到期范围精确回退；不能漏掉前缀外与边界同毫秒的卡。
  const minBuried = repository
    .query(
      `WITH candidates AS (
         SELECT s.enabled,s.eligible,s.due_at,s.buried_until,s.folder_id FROM reading_state s
         WHERE s.buried_until>(SELECT MIN(due_at) FROM reading_state WHERE likely(enabled=1) AND eligible=1)
           ${d1 === null ? '' : 'AND s.buried_until<?'}
         ORDER BY s.buried_until LIMIT ${probeSize}
       ), probe AS (
         SELECT MIN(CASE WHEN s.enabled=1 AND s.eligible=1 AND s.buried_until>s.due_at ${readScope.filter}
                         THEN s.buried_until END) AS hit,COUNT(*) AS examined
         FROM candidates s
       )
       SELECT CASE WHEN hit IS NULL AND examined=${probeSize} THEN (
         SELECT MIN(CASE WHEN s.buried_until>s.due_at THEN s.buried_until END)
         FROM reading_state s WHERE likely(s.enabled=1) AND s.eligible=1 ${readScope.filter}
           ${d1 === null ? '' : 'AND s.due_at<?'}
       ) ELSE hit END AS due_at FROM probe`,
    )
    .get(...upper, ...readScope.args, ...readScope.args, ...upper) as { due_at: number | null };
  const d2 = minBuried.due_at ? Number(minBuried.due_at) : null;
  return d1 !== null && d2 !== null ? Math.min(d1, d2) : (d1 ?? d2);
}

const lastReadingActionSql =
  'SELECT action FROM reading_log WHERE node_id=? AND undone_at IS NULL ORDER BY reviewed_at DESC,rowid DESC LIMIT 1';
export function isReadingDismissed(repository: Reader<typeof lastReadingActionSql>, id: string): boolean {
  const last = repository.query(lastReadingActionSql).get(id) as { action?: unknown } | undefined;
  return last?.action === 'dismiss';
}
