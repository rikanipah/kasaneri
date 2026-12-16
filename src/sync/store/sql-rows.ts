/** 同步操作存储 SQL 查询返回行强类型定义。 */

export type ReviewLogRow = {
  event_id: string;
  node_id: string;
  reviewed_at: number;
  rating: number;
  duration_ms: number | null;
  before_stage: number;
  after_stage: number;
  before_state: string;
  after_state: string;
  undone_at: number | null;
};

export type ReadingLogRow = {
  event_id: string;
  node_id: string;
  reviewed_at: number;
  action: string;
  before_state: string;
  after_state: string;
  undone_at: number | null;
};

export type LatestLocalOpRow = {
  event_id: string;
  node_id: string;
  reviewed_at: number;
  before_state: string;
  after_state: string;
  undone_at: number | null;
  rating?: number;
  action?: string;
};

export type ReviewCardRow = {
  node_id: string;
  enabled: number;
  due_at: number;
  stage: number;
  state: string;
  day_learning: number;
  learning_step: number;
  algorithm_version: string;
  revision: number;
  updated_at: number;
};

export type ReadingStateRow = {
  node_id: string;
  enabled: number;
  due_at: number;
  interval_ms: number;
  reps: number;
  last_read_at: number | null;
  buried_until: number;
  reading_position: number;
  revision: number;
};

export type StudyChangeRow = {
  event_id: string;
  session_id: string;
  node_id: string;
  kind: string;
  reviewed_at: number;
  before_state: string;
  after_state: string;
  undone_at: number | null;
};
