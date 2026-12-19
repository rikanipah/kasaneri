/** 复习会话中的遗忘记录、搁置、暂停与撤销操作执行器。 */
import { randomUUID } from 'node:crypto';
import { t } from '../../core/i18n';
import type { AgainChildSelection, Material, StudySnapshot } from '../../core/model';
import { dayStartMs } from '../../core/study-day';
import type { Schedule } from '../../sync/op-reducers';
import { applyFsrsGrade, type GradeContext, type GradeRow, parseReviewCardState } from '../deck-scheduler';
import type { BuryChange } from '../lifecycle';
import {
  hasPrerequisiteDependents,
  inStudyTransaction,
  loadBalanceStamp,
  type RawReviewCardRow,
  type StudyOperationRow,
} from '../store';
import {
  childOperations,
  resolveCheckedAgainChildren,
  restoreOperation,
  runUndoBury,
  runUndoPause,
  type StudyRow,
} from './undo-engine';
import type { ReviewSessionEnv, ReviewSessionState, ReviewSubmission } from './types';
import { afterShortGrade, rememberShortGrade, shortTarget, type WholeShortTerm } from './short-term';

export interface ReviewSessionLifecycleHost {
  env: ReviewSessionEnv;
  getSession(): ReviewSessionState | null;
  clearQueue(): void;
  focus(id: string): StudySnapshot;
  next(session: ReviewSessionState): void;
  snapshotSession(session: ReviewSessionState): StudySnapshot;
  refreshSession(session: ReviewSessionState): StudySnapshot;
  currentSubmission(session: ReviewSessionState, input: ReviewSubmission): { node: Material; before: RawReviewCardRow };
  gradeContext(): GradeContext;
  matchesMode(node: Material, session: ReviewSessionState, row: RawReviewCardRow | null | undefined): boolean;
  setLastGraded(id: string, at: number): void;
}

export function gradeOp(
  host: ReviewSessionLifecycleHost,
  input: ReviewSubmission & { rating?: 1 | 2 | 3 | 4; againChildren?: AgainChildSelection[] },
): StudySnapshot {
  const session = host.getSession();
  if (!session || session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
  if (session.submitted.has(input.token)) return host.snapshotSession(session);
  const { node, before } = host.currentSubmission(session, input);
  if (
    !host.env.analytics.hasQuotaFor(
      session,
      String(before.review_deck_id),
      Number(before.stage),
      Number(before.due_at),
      Number(before.day_learning || 0),
    )
  ) {
    throw Error(t('已达到此牌组的每日上限，请刷新队列。'));
  }
  const now = host.env.now();
  const eventId = input.token;
  if (input.againChildren !== undefined && (input.rating !== 1 || !Array.isArray(input.againChildren))) {
    throw Error(t('请在父卡的重来操作中选择子卡。'));
  }
  const balance = host.env.pool.loadBalancer;
  const repo = host.env.store.repository;
  const standalone = !inStudyTransaction(repo);
  const preStamp = standalone ? loadBalanceStamp(repo) : null;
  let afterRow: RawReviewCardRow | undefined;
  const cycle = session.wholeShortTerm;
  const member = cycle?.members.get(node.id);
  let nextCycle: WholeShortTerm | undefined;
  let singleDelta = false;
  try {
    repo.transaction(() => {
      const previousLoad = balance.beforeGrade();
      const children = resolveCheckedAgainChildren(
        repo,
        host.env.cacheHub.rawPrerequisites(node.id),
        input.againChildren ?? [],
        n => host.env.store.getRawReviewCardRow(n.id),
      );
      const beforeOperation = host.env.store.withOperationSnapshot(node.id, before) as StudyRow;
      if (![1, 2, 3, 4].includes(Number(input.rating))) throw Error(t('评价无效。'));
      const parentPause = applyFsrsGrade(host.gradeContext(), {
        node,
        repeatState: member?.returnState ?? (input.rating === 1 ? member?.state : undefined),
        before: before as GradeRow,
        rating: input.rating!,
        now,
        eventId,
        details: { durationMs: Math.max(0, Math.min(600000, now - session.shownAt)) },
      });
      for (const child of children) {
        const childEvent = randomUUID();
        const previous = host.env.store.withOperationSnapshot(child.node.id, child.before) as StudyRow;
        const pauseChange = applyFsrsGrade(host.gradeContext(), {
          node: child.node,
          repeatState: cycle?.members.get(child.node.id)?.state,
          before: child.before as GradeRow,
          rating: 1,
          now,
          eventId: childEvent,
          details: { source: 'selected_child_again', parentEventId: eventId },
        });
        host.env.store.insertStudyOperation({
          nodeId: child.node.id,
          eventId: childEvent,
          sessionId: 'again-children:' + eventId,
          kind: 'fsrs',
          now,
          before: pauseChange ? { ...previous, _pauseOrigin: pauseChange } : previous,
          after: host.env.store.getRawReviewCardRow(child.node.id)!,
        });
      }
      host.env.store.clearBuriedOnGrade(node.id, now);
      const buried = host.env.lifecycle.buryRelated(node, now, member ? cycle?.parent : undefined);
      if (buried.length) beforeOperation._buried = buried;
      const after = host.env.store.getRawReviewCardRow(node.id)!;
      afterRow = after;
      nextCycle = afterShortGrade(
        host.env,
        cycle,
        node.id,
        children.map(child => child.node.id),
      );
      host.env.store.insertStudyOperation({
        nodeId: node.id,
        eventId,
        sessionId: session.id,
        kind: 'fsrs',
        now,
        before: parentPause ? { ...beforeOperation, _pauseOrigin: parentPause } : beforeOperation,
        after,
      });
      const single =
        standalone &&
        !children.length &&
        !buried.length &&
        before.eligible === 1 &&
        after.eligible === 1 &&
        after.enabled === 1 &&
        after.review_deck_id === before.review_deck_id;
      singleDelta = standalone && !children.length && !buried.length && !hasPrerequisiteDependents(repo, node.id);
      balance.finishGrade(single ? previousLoad : null);
    });
  } catch (error) {
    host.env.cacheHub.invalidate();
    throw error;
  }
  rememberShortGrade(session, eventId, nextCycle);
  host.setLastGraded(node.id, now);
  session.submitted.add(eventId);
  session.history.push(eventId);
  session.completed++;
  const learnAheadMinutes = Number(host.env.pool.getSettings().learnAheadMinutes ?? 20);
  const learnAheadMs = Number.isFinite(learnAheadMinutes) && learnAheadMinutes > 0 ? learnAheadMinutes * 60000 : 0;
  const keptQueueCounts =
    singleDelta &&
    preStamp !== null &&
    host.env.cacheHub.counts.applyReviewDelta({
      scopeKey: session.folderId ?? '__all__',
      preStamp,
      postStamp: loadBalanceStamp(repo),
      now,
      dayStart: dayStartMs(now, host.env.pool.getSettings().dayStartHour),
      learnAheadMs,
      before,
      after: afterRow,
    });
  if (keptQueueCounts) host.env.cacheHub.invalidateCounts(false, { queueCounts: true });
  else host.env.cacheHub.invalidateCounts();
  host.next(session);
  return host.snapshotSession(session);
}

export function recordForgottenOp(host: ReviewSessionLifecycleHost, id: string): string {
  const node = host.env.store.repository.getNode(id);
  if (!node || node.kind !== 'cloze') throw Error(t('请选择检测卡。'));
  const eventId = randomUUID();
  const now = host.env.now();
  host.env.store.repository.transaction(() => {
    const before: StudyRow | undefined = host.env.store.getRawReviewCardRow(node.id);
    const hasLastReview = Boolean(
      before && parseReviewCardState(String(before.algorithm_version), String(before.state)).lastReviewAt,
    );
    if (!before?.enabled || !hasLastReview) {
      throw Error(t('只有已复习且未暂停的检测卡可以记录遗忘。'));
    }
    const previous = host.env.store.withOperationSnapshot(id, before);
    const pauseChange = applyFsrsGrade(host.gradeContext(), {
      node,
      before: before as GradeRow,
      rating: 1,
      now,
      eventId,
      details: { source: 'directory_forgotten' },
    });
    host.env.store.insertStudyOperation({
      nodeId: id,
      eventId,
      sessionId: 'directory-forgotten',
      kind: 'fsrs',
      now,
      before: pauseChange ? { ...previous, _pauseOrigin: pauseChange } : previous,
      after: host.env.store.getRawReviewCardRow(node.id)!,
    });
  });
  host.clearQueue();
  host.env.cacheHub.invalidate();
  return eventId;
}

export function buryActiveOp(
  host: ReviewSessionLifecycleHost,
  input: ReviewSubmission,
): { change: BuryChange; study: StudySnapshot } {
  const session = host.getSession();
  if (!session || session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
  const { node } = host.currentSubmission(session, input);
  const change = host.env.lifecycle.buryCard(node.id);
  session.queue = session.queue.filter(queued => queued !== node.id);
  if (session.current === node.id) session.current = null;
  host.env.cacheHub.invalidate();
  host.next(session);
  return { change, study: host.snapshotSession(session) };
}

export function pauseActiveOp(host: ReviewSessionLifecycleHost, input: ReviewSubmission) {
  const session = host.getSession();
  if (!session || session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
  const { node } = host.currentSubmission(session, input);
  const change = host.env.lifecycle.setEnabled(node.id, false);
  host.next(session);
  return { change, study: host.snapshotSession(session) };
}

export function undoPauseOp(
  host: ReviewSessionLifecycleHost,
  change: { id: string; before: Schedule; after: Schedule; eventId?: string } | null,
): StudySnapshot | null {
  const session = host.getSession();
  if (!change) return session ? host.snapshotSession(session) : null;
  const stale = runUndoPause(host.env.store.repository, host.env.now, change);
  host.env.cacheHub.invalidate();
  if (!session) return null;
  const result = host.focus(change.id);
  if (stale) (result as StudySnapshot & { pauseUndoStale?: boolean }).pauseUndoStale = true;
  return result;
}

export function undoBuryOp(host: ReviewSessionLifecycleHost, change: BuryChange): StudySnapshot | null {
  const { id } = change;
  runUndoBury(host.env.store.repository, host.env.now, change);
  host.env.cacheHub.invalidate();
  const session = host.getSession();
  if (!session) return null;
  const next = session.current === id ? null : session.current;
  session.queue = session.queue.filter(queued => queued !== id && queued !== next);
  if (next) session.queue.unshift(next);
  session.current = id;
  session.token = randomUUID();
  session.shownAt = host.env.now();
  return host.refreshSession(session);
}

export function applyUndoOp(
  host: ReviewSessionLifecycleHost,
  event: StudyOperationRow,
  sessionId?: string,
): StudySnapshot | null {
  if (sessionId && event.session_id !== sessionId) throw Error(t('复习会话已改变。'));
  const eventId = String(event.event_id);
  const nodeId = String(event.node_id);
  const now = host.env.now();
  const repo = host.env.store.repository;
  const standalone = !inStudyTransaction(repo);
  const preStamp = standalone ? loadBalanceStamp(repo) : null;
  const beforeUndo = standalone ? host.env.store.getRawReviewCardRow(nodeId) : undefined;
  let hasBuried = false;
  try {
    const rawBefore = JSON.parse(String(event.before_state || '{}')) as { _buried?: unknown[] };
    hasBuried = Array.isArray(rawBefore._buried) && rawBefore._buried.length > 0;
  } catch {
    hasBuried = true;
  }
  let singleDelta = false;
  repo.transaction(() => {
    const children = childOperations(repo, eventId);
    if (children.some(child => child.undone_at !== null)) throw Error(t('这批重来已被部分撤销。'));
    restoreOperation(repo, event, now);
    for (const child of children) restoreOperation(repo, child, now);
    singleDelta =
      standalone && event.kind === 'fsrs' && !children.length && !hasBuried && !hasPrerequisiteDependents(repo, nodeId);
  });
  const session = host.getSession();
  const afterUndo = singleDelta ? host.env.store.getRawReviewCardRow(nodeId) : undefined;
  const learnAheadMinutes = Number(host.env.pool.getSettings().learnAheadMinutes ?? 20);
  const learnAheadMs = Number.isFinite(learnAheadMinutes) && learnAheadMinutes > 0 ? learnAheadMinutes * 60000 : 0;
  const keptQueueCounts =
    singleDelta &&
    preStamp !== null &&
    session !== null &&
    host.env.cacheHub.counts.applyReviewDelta({
      scopeKey: session.folderId ?? '__all__',
      preStamp,
      postStamp: loadBalanceStamp(repo),
      now,
      dayStart: dayStartMs(now, host.env.pool.getSettings().dayStartHour),
      learnAheadMs,
      before: beforeUndo,
      after: afterUndo,
    });
  if (keptQueueCounts) {
    host.env.cacheHub.invalidateCounts(false, { queueCounts: true });
    host.env.pool.invalidateLoadBalancer();
  } else {
    host.env.cacheHub.invalidate();
  }
  if (!session) return null;
  if (session.id !== event.session_id) session.queue = [];
  if (session.shortUndo?.has(eventId)) {
    session.wholeShortTerm = session.shortUndo.get(eventId);
    session.shortUndo.delete(eventId);
  }
  const index = session.history.indexOf(eventId);
  if (index >= 0) {
    session.history.splice(index, 1);
    session.completed--;
  }
  const node = host.env.store.repository.getNode(nodeId);
  const row = node ? host.env.store.getRawReviewCardRow(node.id) : null;
  if (
    node &&
    (shortTarget(host.env, session)?.id === nodeId ||
      (host.matchesMode(node, session, row) && !host.env.cacheHub.blockedIds().has(nodeId)))
  ) {
    // 计数失效不会清空已取出的候选。撤销时放回同一会话中尚未作答的卡，
    // 下次取卡仍按当前先修、停用、搁置、到期和额度重新校验。
    if (session.id === event.session_id && session.current && session.current !== nodeId) {
      const next = session.current;
      session.queue = session.queue.filter(id => id !== nodeId && id !== next);
      session.queue.unshift(next);
    }
    session.current = nodeId;
    session.shownAt = now;
    session.token = randomUUID();
    return host.snapshotSession(session);
  }
  return host.refreshSession(session);
}
