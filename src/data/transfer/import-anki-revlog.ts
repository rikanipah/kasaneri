/** Anki 卡片状态构建与复习历史日志导入辅助函数。 */
import { createHash } from 'node:crypto';
import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import { appendSyncOp } from '../../sync/op-reducers';
import {
  type AnkiTrainingContextQuery,
  type AnkiTrainingContextTarget,
  annotateAnkiTrainingContext,
} from './anki-training-context';

type Row = Record<string, SQLOutputValue>;

// 只用于缺少 lrt 时推断最后评分日期，原始历史仍完整导入。
export function isAnkiRating(row: Row): boolean {
  const type = Number(row.type);
  return (
    [1, 2, 3, 4].includes(Number(row.ease)) &&
    type !== 4 &&
    type !== 5 &&
    !(type === 3 && (row.factor === 0 || row.factor === '0'))
  );
}

// left 的低三位表示含当前步在内的剩余步数，学习和再学习使用各自的步长表。
function importedStep(card: Row, stage: number, config: Row | undefined) {
  if (stage !== 1 && stage !== 3) return 0;
  const section = config?.[stage === 1 ? 'new' : 'lapse'] as { delays?: unknown } | undefined;
  const steps = section?.delays;
  const remaining = Number(card.left) % 1000;
  if (!Array.isArray(steps) || !Number.isInteger(remaining) || remaining < 1 || remaining > steps.length) return 0;
  return steps.length - remaining;
}

export function buildImportedAnkiCardState(
  nodeId: string,
  cardRow: Row,
  stage: number,
  dueAt: number,
  now: number,
  lastReviewAt: number | null,
  config: Row | undefined,
) {
  let cdata: { s?: unknown; d?: unknown; lrt?: unknown } = {};
  try {
    cdata = JSON.parse(String(cardRow.data || '{}')) || {};
  } catch {
    // Anki 卡片自定义 JSON 损坏时回退为空对象
  }
  const ivl = Math.max(0, Number(cardRow.ivl || 0));
  const factor = Number(cardRow.factor || 2500);
  const stability = Number(cdata.s) > 0 ? Number(cdata.s) : stage === 0 ? 0 : Math.max(1, ivl || 1);
  const difficulty =
    Number(cdata.d) > 0
      ? Number(cdata.d)
      : stage === 0
        ? 0
        : Math.max(1, Math.min(10, Number((11 - (factor - 1300) / 200).toFixed(2))));
  const lastAt = stage === 0 ? null : Number(cdata.lrt) * 1000 || lastReviewAt || Math.min(now, dueAt - ivl * 86400000);
  return {
    cardId: nodeId,
    stability,
    difficulty,
    state: stage,
    scheduleStatus: stage === 0 ? 'new' : stage === 2 ? 'review' : 'learning',
    dueAt: new Date(dueAt).toISOString(),
    lastReviewAt: lastAt ? new Date(lastAt).toISOString() : null,
    reps: Number(cardRow.reps || 0),
    lapses: Number(cardRow.lapses || 0),
    scheduledDays: ivl,
    learningStep: importedStep(cardRow, stage, config),
  };
}

const insertLogSql =
  'INSERT OR IGNORE INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,?,?,?,?)';
const rawLogSql = `INSERT INTO anki_review_log(source_key,review_id,card_id,node_id,reviewed_at,raw)
     VALUES(?,?,?,?,?,?) ON CONFLICT(source_key,review_id) DO UPDATE SET node_id=COALESCE(anki_review_log.node_id,excluded.node_id)`;
type HistoryTarget = AnkiTrainingContextTarget &
  Parameters<typeof appendSyncOp>[0] & {
    query(
      sql: typeof rawLogSql | typeof insertLogSql | AnkiTrainingContextQuery,
    ): Pick<StatementSync, 'all' | 'get' | 'run'>;
  };

export function importAnkiRevlogs(
  repository: HistoryTarget,
  sourceKey: string,
  revRows: Iterable<Row>,
  cardIdMap: Map<string, string>,
  existing: Map<string, string>,
): number {
  const rawLog = repository.query(rawLogSql);
  const insertLog = repository.query(insertLogSql);
  let imported = 0;
  const insertedEvents: string[] = [];
  const affectedNodes = new Set<string>();
  for (const r of revRows) {
    const cid = String(r.cid);
    const nodeId = cardIdMap.get(cid) || existing.get(`card:${cid}`) || null;
    rawLog.run(sourceKey, String(r.id), cid, nodeId, Number(r.id), JSON.stringify(r));
    if (nodeId) affectedNodes.add(nodeId);
    if (nodeId && Number(r.ease) >= 1 && Number(r.ease) <= 4) {
      const eventId = `anki:${createHash('sha256').update(`${sourceKey}:${r.id}`).digest('hex')}`;
      if (
        insertLog.run(
          eventId,
          nodeId,
          Number(r.id),
          Number(r.ease),
          'anki:historical',
          'null',
          'null',
          JSON.stringify({ sourceKey, anki: r }),
        ).changes
      ) {
        insertedEvents.push(eventId);
        imported += 1;
      }
    }
  }
  if (affectedNodes.size) annotateAnkiTrainingContext(repository, [...affectedNodes]);
  for (const eventId of insertedEvents) appendSyncOp(repository, 'review', eventId);
  return imported;
}
