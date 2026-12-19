/** 按评价实际写入顺序流式读取。显示页的游标不能截断模型前史。 */
import type { StatisticsReader } from './analytics-sql';
import type { CardCurveCursor } from '../../core/model';
import { reviewHistoryFrom, trainingHistory } from './analytics-sql';

export interface ReplayRow {
  id: string;
  at: number;
  rating: 1 | 2 | 3 | 4;
  algorithm: string;
  prior: string;
  next: string;
  eligible: number;
  anki: number | string | null;
  factor: number | string | null;
}

export function cardReplayRows(repository: StatisticsReader, nodeId: string, cutoff: number): Iterable<ReplayRow> {
  return repository
    .query(`SELECT l.event_id AS id,l.reviewed_at AS at,l.rating,
    l.algorithm_version AS algorithm,l.before_state AS prior,l.after_state AS next,
    CASE WHEN ${trainingHistory} THEN 1 ELSE 0 END AS eligible,
    CASE WHEN json_valid(l.details) THEN json_extract(l.details,'$.anki.type') END AS anki,
    CASE WHEN json_valid(l.details) THEN json_extract(l.details,'$.anki.factor') END AS factor
    ${reviewHistoryFrom}
    WHERE l.node_id=? AND l.undone_at IS NULL AND l.reviewed_at>=?
    ORDER BY l.reviewed_at,l.rowid`)
    .iterate(nodeId, cutoff) as Iterable<ReplayRow>;
}

// 只在出现重新初学的候选时核对一次整卡，包含当前显示范围之后的混合来源与已撤销事件。
export function isSingleAnkiHistory(repository: StatisticsReader, nodeId: string): boolean {
  const rows = repository
    .query(`SELECT reviewed_at AS at,rating,
      CASE WHEN algorithm_version='anki:historical' AND before_state='null' AND after_state='null'
        AND undone_at IS NULL AND event_id<>'' THEN details END AS raw
      FROM review_log WHERE node_id=? ORDER BY reviewed_at,rowid`)
    .iterate(nodeId) as Iterable<{ at: number; rating: number; raw: string | null }>;
  let source: string | undefined;
  let card: number | undefined;
  let last = 0;
  for (const row of rows) {
    if (!row.raw || !Number.isSafeInteger(row.at) || row.at <= last || row.at > 253402207200000) return false;
    try {
      const { sourceKey, anki, shortTermRepeat } = JSON.parse(row.raw);
      if (
        typeof sourceKey !== 'string' ||
        !sourceKey.trim() ||
        shortTermRepeat ||
        !Number.isSafeInteger(anki?.cid) ||
        anki.cid <= 0 ||
        anki.id !== row.at ||
        anki.ease !== row.rating ||
        ![1, 2, 3, 4].includes(row.rating) ||
        ![0, 1, 2, 3].includes(anki.type) ||
        (anki.type === 3 && (!Number.isFinite(anki.factor) || anki.factor <= 0))
      )
        return false;
      if (!last) {
        if (anki.type !== 0) return false;
        source = sourceKey;
        card = anki.cid;
      } else if (source !== sourceKey || card !== anki.cid) return false;
    } catch {
      return false;
    }
    last = row.at;
  }
  return last > 0;
}

// 显示窗口独立于混合账本与回放截止日期。多取一行只判定是否还有下一页。
export function queryCardCurvePage(repository: StatisticsReader, nodeId: string, cursor?: CardCurveCursor | null) {
  if (cursor != null && (!Number.isSafeInteger(cursor.at) || typeof cursor.id !== 'string')) {
    throw new TypeError('Invalid card curve cursor');
  }
  // 同毫秒遵循评价链的写入顺序。游标保存事件 ID，避免依赖物理行号长期不变。
  const before = cursor
    ? 'AND (reviewed_at,rowid)<(SELECT reviewed_at,rowid FROM review_log WHERE event_id=? AND node_id=? AND reviewed_at=?)'
    : '';
  const limit = 2048;
  const rows = repository
    .query(`SELECT event_id AS id,reviewed_at AS at,rating FROM review_log
      WHERE node_id=? AND undone_at IS NULL AND rating IN (1,2,3,4)
      AND CASE WHEN json_valid(details) THEN COALESCE(json_extract(details,'$.shortTermRepeat'),0)=0 ELSE 1 END
      ${before}
      ORDER BY reviewed_at DESC,rowid DESC LIMIT ?`)
    .all(nodeId, ...(cursor ? [cursor.id, nodeId, cursor.at] : []), limit + 1) as Array<
    CardCurveCursor & { rating: number }
  >;
  const last = rows[limit - 1];
  const curveCursor = rows.length > limit ? { at: last.at, id: last.id } : null;
  if (curveCursor) rows.pop();
  return { rows, curveCursor };
}
