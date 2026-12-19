/** 基于按到期日物化表的复习与待办计数查询，冷启动全量到期避免全表聚合。 */
import type { StudyLock } from './deck-scope';
import type { StatisticsReader } from './analytics-sql';
import type { QuotaReader } from './quota-sql';
import type { DeckReviewCountRow, FolderReadingCountRow, FolderReviewCountRow, QueueCountByDeckRow } from './sql-rows';

type Scope = { filter: string; args: unknown[] };

function hasBuriedReview(repository: QuotaReader): boolean {
  const row = repository
    .query(
      "SELECT total FROM review_due_day_totals WHERE review_deck_id='__buried__' AND folder_id='' AND stage=0 AND day_learning=0 AND due_day=-2",
    )
    .get() as { total?: number } | undefined;
  return Number(row?.total || 0) > 0;
}

function hasBuriedReading(repository: StatisticsReader): boolean {
  const row = repository
    .query("SELECT total FROM reading_due_day_totals WHERE folder_id='__buried__' AND due_day=-2")
    .get() as { total?: number } | undefined;
  return Number(row?.total || 0) > 0;
}

function isNegativeOrZero(now: number): boolean {
  return !Number.isFinite(now) || now <= 0;
}

export function queryMaterializedQueueCounts(
  repository: QuotaReader,
  lock: StudyLock,
  scope: Scope,
  now: number,
  horizon: number,
): QueueCountByDeckRow[] | null {
  if (isNegativeOrZero(now)) return null;
  const nowDay = Math.floor(now / 86400000);
  const dayStart = nowDay * 86400000;
  const scopeArgs = scope.args as Array<string | number | null>;
  const lockArgs = lock.args as Array<string | number | null>;
  const matScope = scope.filter.replaceAll('r.', 't.');
  const decks = new Map<string, { fresh: number; review: number; intradayLearning: number; dayLearning: number }>();
  const touch = (id: string) => {
    let entry = decks.get(id);
    if (!entry) {
      entry = { fresh: 0, review: 0, intradayLearning: 0, dayLearning: 0 };
      decks.set(id, entry);
    }
    return entry;
  };
  const addStage = (id: string, stage: number, dayLearning: number, delta: number) => {
    const entry = touch(id);
    if (stage === 0) entry.fresh += delta;
    else if (stage === 2) entry.review += delta;
    else if (stage === 1 || stage === 3) {
      if (dayLearning === 1) entry.dayLearning += delta;
      else entry.intradayLearning += delta;
    }
  };

  for (const row of repository
    .query(`SELECT t.review_deck_id AS id,t.stage,t.day_learning,SUM(t.total) AS n
      FROM review_due_day_totals t
      WHERE t.due_day>=-1 AND t.due_day<? ${matScope}
      GROUP BY t.review_deck_id,t.stage,t.day_learning HAVING SUM(t.total)>0`)
    .all(nowDay, ...scopeArgs) as Array<{ id: unknown; stage: unknown; day_learning: unknown; n: unknown }>) {
    addStage(String(row.id), Number(row.stage), Number(row.day_learning), Number(row.n));
  }

  if (lockArgs.length > 0) {
    for (const row of repository
      .query(`SELECT r.review_deck_id AS id,r.stage,COALESCE(r.day_learning,0) AS day_learning,COUNT(*) AS n
        FROM review_cards r
        WHERE r.node_id IN(SELECT value FROM json_each(?))
          AND r.enabled=1 AND r.eligible=1 AND COALESCE(r.buried_until,0)=0 AND r.due_at<? ${scope.filter}
        GROUP BY r.review_deck_id,r.stage,COALESCE(r.day_learning,0)`)
      .all(lockArgs[0]!, dayStart, ...scopeArgs) as Array<{
      id: unknown;
      stage: unknown;
      day_learning: unknown;
      n: unknown;
    }>) {
      addStage(String(row.id), Number(row.stage), Number(row.day_learning), -Number(row.n));
    }
  }

  const mergeRows = (rows: QueueCountByDeckRow[]) => {
    for (const row of rows) {
      const entry = touch(String(row.id));
      entry.fresh += Number(row.fresh);
      entry.review += Number(row.review);
      entry.intradayLearning += Number(row.intradayLearning);
      entry.dayLearning += Number(row.dayLearning);
    }
  };

  mergeRows(
    repository
      .query(`${lock.cte}SELECT r.review_deck_id AS id,
      SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
      SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
      SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS intradayLearning,
      SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=1 AND r.due_at<=? THEN 1 ELSE 0 END) AS dayLearning
      FROM review_cards r
      WHERE likely(r.enabled=1) AND r.eligible=1 AND COALESCE(r.buried_until,0)=0
        AND r.due_at>=? AND r.due_at<=? AND ${lock.clause} ${scope.filter}
      GROUP BY r.review_deck_id`)
      .all(...lockArgs, now, now, horizon, now, dayStart, horizon, ...scopeArgs) as QueueCountByDeckRow[],
  );

  if (hasBuriedReview(repository)) {
    mergeRows(
      repository
        .query(`${lock.cte}SELECT r.review_deck_id AS id,
        SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
        SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
        SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS intradayLearning,
        SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=1 AND r.due_at<=? THEN 1 ELSE 0 END) AS dayLearning
        FROM review_cards r
        WHERE r.enabled=1 AND r.eligible=1 AND r.buried_until>0
          AND r.due_at<=? AND r.buried_until<=? AND ${lock.clause} ${scope.filter}
        GROUP BY r.review_deck_id`)
        .all(...lockArgs, now, now, horizon, now, horizon, now, ...scopeArgs) as QueueCountByDeckRow[],
    );
  }

  const result: QueueCountByDeckRow[] = [];
  for (const [id, entry] of decks) {
    if (entry.fresh > 0 || entry.review > 0 || entry.intradayLearning > 0 || entry.dayLearning > 0) {
      result.push({ id, ...entry });
    }
  }
  return result;
}

export function queryMaterializedReadingByFolder(
  repository: StatisticsReader,
  now: number,
): FolderReadingCountRow[] | null {
  if (isNegativeOrZero(now)) return null;
  const nowDay = Math.floor(now / 86400000);
  const dayStart = nowDay * 86400000;
  const totals = new Map<string, number>();
  const add = (fid: unknown, n: unknown) => {
    if (fid === null || fid === undefined || fid === '') return;
    const key = String(fid);
    totals.set(key, (totals.get(key) ?? 0) + Number(n));
  };
  for (const row of repository
    .query(
      'SELECT folder_id,SUM(total) AS n FROM reading_due_day_totals WHERE due_day>=-1 AND due_day<? GROUP BY folder_id HAVING SUM(total)>0',
    )
    .all(nowDay) as Array<{ folder_id: unknown; n: unknown }>) {
    add(row.folder_id, row.n);
  }
  for (const row of repository
    .query(`SELECT s.folder_id,COUNT(*) AS n FROM reading_state s
      WHERE s.enabled=1 AND s.eligible=1 AND COALESCE(s.buried_until,0)=0 AND s.due_at>=? AND s.due_at<=?
      GROUP BY s.folder_id`)
    .all(dayStart, now) as Array<{ folder_id: unknown; n: unknown }>) {
    add(row.folder_id, row.n);
  }
  if (hasBuriedReading(repository)) {
    for (const row of repository
      .query(`SELECT s.folder_id,COUNT(*) AS n FROM reading_state s
        WHERE s.enabled=1 AND s.eligible=1 AND s.buried_until>0 AND s.due_at<=? AND s.buried_until<=?
        GROUP BY s.folder_id`)
      .all(now, now) as Array<{ folder_id: unknown; n: unknown }>) {
      add(row.folder_id, row.n);
    }
  }
  return [...totals].filter(([, n]) => n > 0).map(([folder_id, readingDue]) => ({ folder_id, readingDue }));
}

function queryMaterializedReviewGrouped(
  repository: StatisticsReader,
  column: 'folder_id' | 'review_deck_id',
  lock: StudyLock,
  now: number,
  horizon: number,
): Map<string, { fresh: number; intradayLearning: number; dayLearning: number; review: number; due: number }> | null {
  if (isNegativeOrZero(now)) return null;
  const nowDay = Math.floor(now / 86400000);
  const dayStart = nowDay * 86400000;
  const lockArgs = lock.args as Array<string | number | null>;
  const map = new Map<
    string,
    { fresh: number; intradayLearning: number; dayLearning: number; review: number; due: number }
  >();
  const touch = (rawKey: unknown) => {
    if (rawKey === null || rawKey === undefined || rawKey === '') return null;
    const key = String(rawKey);
    let entry = map.get(key);
    if (!entry) {
      entry = { fresh: 0, intradayLearning: 0, dayLearning: 0, review: 0, due: 0 };
      map.set(key, entry);
    }
    return entry;
  };
  const addStage = (rawKey: unknown, stage: number, dayLearning: number, delta: number) => {
    const entry = touch(rawKey);
    if (!entry) return;
    entry.due += delta;
    if (stage === 0) entry.fresh += delta;
    else if (stage === 2) entry.review += delta;
    else if (stage === 1 || stage === 3) {
      if (dayLearning === 1) entry.dayLearning += delta;
      else entry.intradayLearning += delta;
    }
  };

  for (const row of repository
    .query(`SELECT t.${column} AS k,t.stage,t.day_learning,SUM(t.total) AS n
      FROM review_due_day_totals t WHERE t.due_day>=-1 AND t.due_day<?
      GROUP BY t.${column},t.stage,t.day_learning HAVING SUM(t.total)>0`)
    .all(nowDay) as Array<{ k: unknown; stage: unknown; day_learning: unknown; n: unknown }>) {
    addStage(row.k, Number(row.stage), Number(row.day_learning), Number(row.n));
  }

  if (lockArgs.length > 0) {
    for (const row of repository
      .query(`SELECT r.${column} AS k,r.stage,COALESCE(r.day_learning,0) AS day_learning,COUNT(*) AS n
        FROM review_cards r
        WHERE r.node_id IN(SELECT value FROM json_each(?))
          AND r.enabled=1 AND r.eligible=1 AND COALESCE(r.buried_until,0)=0 AND r.due_at<?
        GROUP BY r.${column},r.stage,COALESCE(r.day_learning,0)`)
      .all(lockArgs[0]!, dayStart) as Array<{ k: unknown; stage: unknown; day_learning: unknown; n: unknown }>) {
      addStage(row.k, Number(row.stage), Number(row.day_learning), -Number(row.n));
    }
  }

  const mergeSlice = (whereExtra: string, sliceArgs: Array<string | number | null>) => {
    for (const row of repository
      .query(`${lock.cte}SELECT r.${column} AS k,
      SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
      SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS intradayLearning,
      SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=1 AND r.due_at<=? THEN 1 ELSE 0 END) AS dayLearning,
      SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
      SUM(CASE WHEN r.due_at<=? THEN 1 ELSE 0 END) AS due
      FROM review_cards r
      WHERE ${whereExtra} AND ${lock.clause}
      GROUP BY r.${column}`)
      .all(...lockArgs, now, horizon, now, now, now, ...sliceArgs) as Array<{
      k: unknown;
      fresh: unknown;
      intradayLearning: unknown;
      dayLearning: unknown;
      review: unknown;
      due: unknown;
    }>) {
      const entry = touch(row.k);
      if (!entry) continue;
      entry.fresh += Number(row.fresh);
      entry.intradayLearning += Number(row.intradayLearning);
      entry.dayLearning += Number(row.dayLearning);
      entry.review += Number(row.review);
      entry.due += Number(row.due);
    }
  };

  mergeSlice('likely(r.enabled=1) AND r.eligible=1 AND COALESCE(r.buried_until,0)=0 AND r.due_at>=? AND r.due_at<=?', [
    dayStart,
    horizon,
  ]);
  if (hasBuriedReview(repository)) {
    mergeSlice('r.enabled=1 AND r.eligible=1 AND r.buried_until>0 AND r.due_at<=? AND r.buried_until<=?', [
      horizon,
      now,
    ]);
  }
  return map;
}

export function queryMaterializedReviewByFolder(
  repository: StatisticsReader,
  lock: StudyLock,
  now: number,
  horizon: number,
): FolderReviewCountRow[] | null {
  const map = queryMaterializedReviewGrouped(repository, 'folder_id', lock, now, horizon);
  if (!map) return null;
  const out: FolderReviewCountRow[] = [];
  for (const [folder_id, c] of map) {
    const learning = c.intradayLearning + c.dayLearning;
    if (c.fresh > 0 || learning > 0 || c.review > 0 || c.due > 0) {
      out.push({ folder_id, fresh: c.fresh, learning, review: c.review, fsrsDue: c.due });
    }
  }
  return out;
}

export function queryMaterializedReviewByDeck(
  repository: StatisticsReader,
  lock: StudyLock,
  now: number,
  horizon: number,
): DeckReviewCountRow[] | null {
  const map = queryMaterializedReviewGrouped(repository, 'review_deck_id', lock, now, horizon);
  if (!map) return null;
  const out: DeckReviewCountRow[] = [];
  for (const [deckId, c] of map) {
    if (c.fresh > 0 || c.intradayLearning > 0 || c.dayLearning > 0 || c.review > 0 || c.due > 0) {
      out.push({ deckId, ...c });
    }
  }
  return out;
}
