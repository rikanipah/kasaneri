/** 为同一导入评分补齐缺失分段，或依据后续无评分重置关闭旧段。 */
import type { SyncOp } from '../../core/action-contracts';
import type { WriteStatement } from './ops-sql';
const fillTrainingSql = `UPDATE review_log SET details=?
  WHERE event_id=? AND node_id=? AND reviewed_at=? AND rating=?
    AND (details=? OR CASE WHEN ?=1 AND json_valid(details) THEN
      json_type(details,'$.training.segmentStart') IN ('integer','null')
      AND details=json_set(?,'$.training',json_object('segmentStart',json_extract(details,'$.training.segmentStart')))
    ELSE 0 END)
    AND algorithm_version='anki:historical' AND before_state='null' AND after_state='null'
    AND undone_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM anki_review_log WHERE source_key=? AND card_id=? AND node_id=review_log.node_id
    )`;

export function fillMissingAnkiTraining(db: WriteStatement<typeof fillTrainingSql>, op: SyncOp): boolean {
  if (
    op.algorithmVersion !== 'anki:historical' ||
    op.beforeState !== 'null' ||
    op.afterState !== 'null' ||
    op.undoneAt !== null ||
    typeof op.details !== 'string' ||
    !op.details.includes('"training"')
  )
    return false;
  type Imported = {
    training?: {
      segmentStart?: number | null;
      reset?: { id: number; cid: number; type: number; ease: number; factor: number };
    };
    sourceKey?: string;
    anki?: { id?: number; cid?: number; type?: number; ease?: number; factor?: number };
  };
  let parsed: Imported | null;
  try {
    parsed = JSON.parse(op.details);
  } catch {
    return false;
  }
  if (!parsed) return false;
  const { training, ...original } = parsed;
  const { sourceKey, anki } = original;
  const start = training?.segmentStart;
  const reset = training?.reset;
  if (
    !training ||
    Object.keys(training).length !== (reset ? 2 : 1) ||
    start === undefined ||
    (start !== null && (!Number.isSafeInteger(start) || start <= 0 || start > op.reviewedAt)) ||
    !sourceKey ||
    typeof sourceKey !== 'string' ||
    !anki ||
    !Number.isSafeInteger(anki.cid) ||
    anki.id !== op.reviewedAt ||
    anki.ease !== op.rating ||
    ![1, 2, 3, 4].includes(op.rating ?? 0) ||
    ![0, 1, 2, 3].includes(anki.type ?? -1) ||
    (anki.type === 3 && !anki.factor)
  )
    return false;
  if (
    reset &&
    (start !== null ||
      Object.keys(reset).length !== 5 ||
      !Number.isSafeInteger(reset.id) ||
      reset.id <= op.reviewedAt ||
      reset.id > 253402207200000 ||
      reset.cid !== anki.cid ||
      reset.type !== 4 ||
      reset.ease !== 0 ||
      reset.factor !== 0)
  )
    return false;
  const details = JSON.stringify({ ...original, training: { segmentStart: start, reset } });
  return (
    db
      .query(fillTrainingSql)
      .run(
        details,
        op.id,
        op.nodeId,
        op.reviewedAt,
        op.rating,
        JSON.stringify(original),
        reset ? 1 : 0,
        JSON.stringify(original),
        sourceKey,
        String(anki.cid),
      ).changes === 1
  );
}
