/** 同步排程的历史投影。只匹配同卡、同一笔操作和互逆快照，不传播本机撤销权限。 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { t } from '../../core/i18n';
import type { Repository } from '../../core/model';
import { readStudyChangeRows } from '../store';
import type { SyncOp } from './engine';
import type { Schedule } from './schedule-state';
import { excerptUndoId, type TodoShift } from './todo-shift';

export type HistoryDetails = { excerptEvent?: string; undoScheduleId?: string };
type Details = HistoryDetails & { action: string; operation?: string; todoShift?: TodoShift };
type Projection = {
  annotation?: { historyId: string; operation: 'excerpt' } | { compensation: true };
  undone?: { id: string; at: number };
  skip?: boolean;
};
export function scheduleReverseId(id: string, eventId: string) {
  return (
    'schedule:' +
    createHash('sha256')
      .update(JSON.stringify(['schedule-undo-v1', id, eventId]))
      .digest('hex')
  );
}

export function historyPair(
  db: Repository,
  session: string,
  op: SyncOp,
  details: Details,
  before: Schedule,
  after: Schedule,
): Projection {
  const excerpt = details.excerptEvent,
    undo = details.undoScheduleId;
  const invalid = () => Error(t('撤销引用无效。'));
  let original: string, reverse: string;
  if (excerpt !== undefined) {
    const shift = details.todoShift;
    if (
      typeof excerpt !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(excerpt) ||
      undo !== undefined ||
      details.action !== 'queue' ||
      details.operation !== 'excerpt-sync' ||
      !shift ||
      !!shift.previous.pending === !!shift.next.pending
    )
      throw invalid();
    original = 'schedule:' + excerpt;
    reverse = excerptUndoId(op.nodeId, shift.previous.pending ?? shift.next.pending)!;
    if (op.id !== (shift.previous.pending ? reverse : original)) throw invalid();
  } else {
    if (before.hold === after.hold && before.buried === after.buried) {
      if (undo !== undefined) throw invalid();
      return {};
    }
    if (
      undo !== undefined &&
      (typeof undo !== 'string' ||
        !/^schedule:[a-f0-9-]{36}$/.test(undo) ||
        details.action !== 'queue' ||
        op.id !== scheduleReverseId(op.nodeId, undo))
    )
      throw invalid();
    if (details.action !== 'queue') return {};
    original = undo ?? op.id;
    reverse = scheduleReverseId(op.nodeId, original);
  }
  const reversing = op.id === reverse;
  const annotation = reversing
    ? ({ compensation: true } as const)
    : excerpt
      ? ({ operation: 'excerpt', historyId: excerpt } as const)
      : undefined;
  const [peer] = readStudyChangeRows(db, session, [reversing ? original : reverse]);
  // 撤销先到只保存凭据，不能在原操作缺席时改变本机排程。
  if (!peer) return { annotation, skip: reversing };
  const envelope = JSON.parse(peer.after_state);
  const other = JSON.parse(envelope.details) as Details;
  if (
    peer.node_id !== op.nodeId ||
    other.action !== 'queue' ||
    other.excerptEvent !== excerpt ||
    other.undoScheduleId !== (reversing || excerpt ? undefined : original) ||
    !isDeepStrictEqual(JSON.parse(peer.before_state), after) ||
    !isDeepStrictEqual(JSON.parse(envelope.schedule), before) ||
    !isDeepStrictEqual(other.todoShift?.previous, details.todoShift?.next) ||
    !isDeepStrictEqual(other.todoShift?.next, details.todoShift?.previous)
  ) {
    if (reversing) throw invalid();
    return { annotation };
  }
  return { annotation, undone: { id: original, at: reversing ? op.reviewedAt : peer.reviewed_at }, skip: !reversing };
}
