/** 学习域强类型持久化记录与历史快照兼容解析器。 */

export interface ReviewCardRecord {
  nodeId: string;
  reviewDeckId: string;
  algorithmVersion: string;
  stateJson: string;
  stage: number;
  learningStep: number;
  dayLearning: number;
  dueAt: number;
  buriedUntil: number | null;
  enabled: number;
  lapses: number;
  reps: number;
  scheduledDays: number;
  stability: number;
  difficulty: number;
  revision: number;
  updatedAt: number;
}

export interface ReadingStateRecord {
  nodeId: string;
  enabled: number;
  dueAt: number;
  intervalMs: number;
  reps: number;
  lastReadAt: number | null;
  buriedUntil: number | null;
  revision: number;
}

export interface StudyOperationSnapshot {
  leechTagPresent: boolean;
  readingState: ReadingStateRecord | null;
}

export interface CardLocationRecord {
  folderId: string | null;
  reviewDeckId: string | null;
}

export interface FilteredClozeFilter {
  tag?: string;
  deckId?: string | null;
  onlyDue?: boolean;
  onlyLapsed?: boolean;
  limit?: number;
}

export interface RawReviewCardRow {
  eligible: number;
  node_id: string;
  review_deck_id: string;
  algorithm_version: string;
  state: string;
  stage: number;
  learning_step: number;
  day_learning: number;
  due_at: number;
  buried_until: number | null;
  enabled: number;
  lapses: number;
  reps: number;
  scheduled_days: number;
  stability: number;
  difficulty: number;
  revision: number;
  updated_at: number;
}

export interface RawReadingStateRow {
  node_id: string;
  enabled: number;
  due_at: number;
  interval_ms: number;
  reps: number;
  last_read_at: number | null;
  buried_until: number | null;
  revision: number;
}

export function toReviewCardRecord(row: RawReviewCardRow): ReviewCardRecord {
  return {
    nodeId: String(row.node_id),
    reviewDeckId: String(row.review_deck_id),
    algorithmVersion: String(row.algorithm_version),
    stateJson: String(row.state),
    stage: Number(row.stage),
    learningStep: Number(row.learning_step ?? 0),
    dayLearning: Number(row.day_learning ?? 0),
    dueAt: Number(row.due_at),
    buriedUntil: row.buried_until == null ? null : Number(row.buried_until),
    enabled: Number(row.enabled),
    lapses: Number(row.lapses ?? 0),
    reps: Number(row.reps ?? 0),
    scheduledDays: Number(row.scheduled_days ?? 0),
    stability: Number(row.stability ?? 0),
    difficulty: Number(row.difficulty ?? 0),
    revision: Number(row.revision ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

export function toReadingStateRecord(row: RawReadingStateRow): ReadingStateRecord {
  return {
    nodeId: String(row.node_id),
    enabled: Number(row.enabled),
    dueAt: Number(row.due_at),
    intervalMs: Number(row.interval_ms ?? 0),
    reps: Number(row.reps ?? 0),
    lastReadAt: row.last_read_at == null ? null : Number(row.last_read_at),
    buriedUntil: row.buried_until == null ? null : Number(row.buried_until),
    revision: Number(row.revision ?? 0),
  };
}

/** 解析操作快照，兼容历史 `_leech` / `_push` 序列化格式。 */
export function parseStudyOperationSnapshot(raw: unknown): StudyOperationSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as {
    leechTagPresent?: unknown;
    readingState?: RawReadingStateRow | ReadingStateRecord | null;
    _leech?: unknown;
    _push?: RawReadingStateRow | null;
  };
  const leechTagPresent = typeof obj.leechTagPresent === 'boolean' ? obj.leechTagPresent : Boolean(obj._leech);
  let readingState: ReadingStateRecord | null = null;
  if (obj.readingState && typeof obj.readingState === 'object') {
    readingState =
      'nodeId' in obj.readingState ? obj.readingState : toReadingStateRecord(obj.readingState as RawReadingStateRow);
  } else if (obj._push && typeof obj._push === 'object') {
    readingState = toReadingStateRecord(obj._push);
  }
  return { leechTagPresent, readingState };
}
