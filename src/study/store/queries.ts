/** 学习域只读 SQL 查询集合，收拢卡片状态、位置、难点计数与筛选抽卡。 */
import { DEFAULT_REVIEW_DECK_ID, isReviewDeckId } from '../../core/model';
import type { Repository } from '../../data/database';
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

export function getRawReviewCardRow(repository: Repository, id: string): RawReviewCardRow | undefined {
  return repository.query('SELECT * FROM review_cards WHERE node_id=?').get(id) as RawReviewCardRow | undefined;
}

export function getRawReadingStateRow(repository: Repository, id: string): RawReadingStateRow | undefined {
  return repository.query('SELECT * FROM reading_state WHERE node_id=?').get(id) as RawReadingStateRow | undefined;
}

export function getReviewCard(repository: Repository, id: string): ReviewCardRecord | undefined {
  const row = getRawReviewCardRow(repository, id);
  return row ? toReviewCardRecord(row) : undefined;
}

export function getReadingState(repository: Repository, id: string): ReadingStateRecord | undefined {
  const row = getRawReadingStateRow(repository, id);
  return row ? toReadingStateRecord(row) : undefined;
}

export function getReviewDeckId(repository: Repository, id: string): string {
  const row = repository.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(id) as
    | { review_deck_id?: string | null }
    | undefined;
  return String(row?.review_deck_id ?? DEFAULT_REVIEW_DECK_ID);
}

export function isReviewCardEnabled(repository: Repository, id: string): boolean {
  const row = repository.query('SELECT enabled FROM review_cards WHERE node_id=?').get(id) as
    | { enabled?: number }
    | undefined;
  return Boolean(row?.enabled);
}

export function isNodeStudyReady(repository: Repository, id: string): boolean {
  const row = repository.query('SELECT study_ready AS ready FROM nodes WHERE id=?').get(id) as
    | { ready?: number }
    | undefined;
  return Boolean(row?.ready);
}

export function isNodePushReady(repository: Repository, id: string): boolean {
  const row = repository.query('SELECT push_ready AS ready FROM nodes WHERE id=?').get(id) as
    | { ready?: number }
    | undefined;
  return Boolean(row?.ready);
}

export function hasLeechTag(repository: Repository, id: string): boolean {
  return Boolean(repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='leech'").get(id));
}

export function countActiveLapses(repository: Repository, id: string): number {
  const row = repository
    .query('SELECT count(*) n FROM review_log WHERE node_id=? AND rating=1 AND undone_at IS NULL')
    .get(id) as { n?: number } | undefined;
  return Number(row?.n || 0);
}

export function queryCardLocation(repository: Repository, id: string): CardLocationRecord | undefined {
  return repository
    .query(
      `SELECT n.folder_id AS folderId,r.review_deck_id AS reviewDeckId FROM nodes n
       LEFT JOIN review_cards r ON r.node_id=n.id AND n.kind='cloze' WHERE n.id=?`,
    )
    .get(id) as CardLocationRecord | undefined;
}

export function queryFilteredClozeIds(repository: Repository, filter: FilteredClozeFilter, now: number): string[] {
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
  const rows = repository
    .query(
      `SELECT n.id
       FROM nodes n
       JOIN review_cards r ON r.node_id=n.id
       WHERE ${conditions.join(' AND ')}
       ORDER BY r.lapses DESC, r.due_at ASC, n.position ASC
       LIMIT ?`,
    )
    .all(...args, limit) as Array<{ id: string }>;
  return rows.map(row => String(row.id));
}

export function queryLoadBalanceCounts(
  repository: Repository,
  dayStart: number,
  endMs: number,
): Array<{ deckId: string; dueAt: number; count: number }> {
  return repository
    .query(
      `SELECT r.review_deck_id AS deckId,r.due_at AS dueAt,count(*) AS count
       FROM review_cards r
       WHERE r.enabled=1 AND r.eligible=1 AND r.stage=2 AND r.due_at>=? AND r.due_at<?
       GROUP BY r.review_deck_id,r.due_at`,
    )
    .all(dayStart, endMs) as Array<{ deckId: string; dueAt: number; count: number }>;
}

export function queryRelatedDueOffsets(
  repository: Repository,
  nodeId: string,
  startMs: number,
  endMs: number,
): number[] {
  const rows = repository
    .query(
      `SELECT r.due_at AS dueAt
       FROM review_cards r
       WHERE r.enabled=1 AND r.eligible=1 AND r.stage=2 AND r.due_at>=? AND r.due_at<?
         AND r.node_id IN (
           SELECT child_id FROM card_relations WHERE parent_id=?
           UNION
           SELECT parent_id FROM card_relations WHERE child_id=?
         )`,
    )
    .all(startMs, endMs, nodeId, nodeId) as Array<{ dueAt: number }>;
  return rows.map(row => Number(row.dueAt));
}

export function nextReadingDueAt(repository: Repository, folderId: string | null): number | null {
  const readScope = deckScopeOn('s.folder_id', folderId);
  const minDue = repository
    .query(
      `SELECT s.due_at FROM reading_state s
       WHERE s.enabled=1 AND s.eligible=1 AND COALESCE(s.buried_until,0)<=s.due_at ${readScope.filter}
       ORDER BY s.due_at ASC LIMIT 1`,
    )
    .get(...readScope.args) as { due_at?: number } | undefined;
  const minBuried = repository
    .query(
      `SELECT MIN(s.buried_until) AS due_at FROM reading_state s
       WHERE s.enabled=1 AND s.eligible=1 AND COALESCE(s.buried_until,0)>s.due_at ${readScope.filter}`,
    )
    .get(...readScope.args) as { due_at?: number } | undefined;
  const d1 = minDue?.due_at ? Number(minDue.due_at) : null;
  const d2 = minBuried?.due_at ? Number(minBuried.due_at) : null;
  return d1 !== null && d2 !== null ? Math.min(d1, d2) : (d1 ?? d2);
}
