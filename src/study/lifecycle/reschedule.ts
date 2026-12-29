/** 固定本批外部负载，窄窗口先落日，再依次加入已确定的排程。 */
import { summarizeReschedulePreview, type ReschedulePreviewRow } from '../../core/reschedule-preview';
import { t } from '../../core/i18n';
import { algorithmStateFields } from '../../core/study-interval';
import { knownReviewAlgorithm, learnedDates, missingFastTrack } from '../../core/memory-gap';
import { dayStartMs, offsetStudyDayStart, studyDayInterval } from '../../core/study-day';
import { readSchedule, recordStudyChange } from '../../sync/op-reducers';
import { constrainedFuzzBounds, reviewDrawInterval } from '../deck-scheduler';
import {
  reviewDeckScope,
  listReviewCardsForReschedule,
  updateRescheduledReviewCard,
  queryBatchLoadCounts,
  queryBatchRelated,
} from '../store';
import type { LifecycleEnv } from './env';

type RescheduleState = {
  stabilityFast?: unknown;
  stability?: unknown;
  reps?: unknown;
  scheduledDays?: unknown;
  lastReviewAt?: string | number | Date | null;
  dueAt?: string | number | Date;
  finalIntervalDays?: unknown;
  algorithmIntervalDays?: unknown;
  algorithmRoundedDays?: unknown;
  algorithmDueAt?: unknown;
};

function nextInterval(
  scheduler: { model?: { nextInterval(input: unknown, retention: number): number } } | null | undefined,
  state: RescheduleState,
  retention: number,
): number {
  const model = scheduler?.model;
  if (!model) return 0;
  for (const input of [Number(state?.stability), state]) {
    try {
      const value = model.nextInterval(input, retention);
      if (Number.isFinite(value) && value > 0) return value;
    } catch {}
  }
  return 0;
}

export type Change = { id: string; deckId: string; due: number; state: string };

function calculate(
  ctx: LifecycleEnv,
  folderId: string | null,
  now: number,
  write: (change: Change) => void,
  preview?: ReschedulePreviewRow[],
  included?: ReadonlySet<string>,
) {
  const scope = reviewDeckScope(folderId);
  const rows = listReviewCardsForReschedule(ctx.store.repository, scope.filter, scope.args);
  const settings = ctx.pool.getSettings();
  const dayStartHour = settings.dayStartHour;
  const loadBalanceEnabled = settings.loadBalance === true;
  const batchDay = dayStartMs(now, dayStartHour);
  const planned = loadBalanceEnabled ? new Map<string, number>() : undefined;
  function* candidates() {
    for (const row of rows) {
      if (included && !included.has(row.deckId)) continue;
      const skip = (reason: Extract<ReschedulePreviewRow, { kind: 'skipped' }>['reason']) =>
        preview?.push({ id: row.id, deckId: row.deckId, kind: 'skipped', reason });
      if (!knownReviewAlgorithm(row.algorithm_version)) {
        skip('invalid-state');
        continue;
      }
      let state: RescheduleState;
      try {
        state = JSON.parse(String(row.state));
      } catch {
        skip('invalid-state');
        continue;
      }
      const dates = state && learnedDates(state);
      if (!dates) {
        skip('invalid-state');
        continue;
      }
      const stability = Number(state?.stability);
      if (!Number.isFinite(stability) || stability <= 0) {
        skip('invalid-state');
        continue;
      }
      const deckId = String(row.deckId),
        profile = ctx.pool.getProfiles().resolve(deckId);
      if (missingFastTrack(row.algorithm_version, profile.fsrsVersion, state.stabilityFast)) {
        skip('missing-fast');
        continue;
      }
      if (profile.fsrsVersion === 'FSRS-6' && !row.historyComplete) {
        skip('history-gap');
        continue;
      }
      const scheduler = ctx.pool.schedulerForDeck(deckId);
      const algorithmIntervalDays = nextInterval(scheduler, state, profile.desiredRetention);
      if (!Number.isFinite(algorithmIntervalDays) || algorithmIntervalDays <= 0) {
        skip('invalid-interval');
        continue;
      }
      const baseNow = dates.last;
      const maximumDays = Math.max(1, Math.round(Number(profile.maximumInterval) || 36500));
      const [low, high] = constrainedFuzzBounds(algorithmIntervalDays, 1, maximumDays);
      const drawDays =
        !loadBalanceEnabled && settings.reviewFuzz && algorithmIntervalDays <= maximumDays && high > low
          ? reviewDrawInterval(algorithmIntervalDays, Number(state.stability), scheduler, profile, 1, maximumDays)
          : algorithmIntervalDays;
      yield { row, state, dates, deckId, algorithmIntervalDays, drawDays, baseNow, maximumDays, low, high };
    }
  }
  const list = loadBalanceEnabled ? Array.from(candidates()) : undefined;
  const pending = new Set<string>();
  const loads = new Map<string, Map<number, number>>();
  function adjust(deck: string, dueAt: number, delta: number) {
    if (!Number.isFinite(dueAt)) return;
    const key = ctx.pool.presetKeyFor(deck);
    let days = loads.get(key);
    if (!days) loads.set(key, (days = new Map()));
    const day = dayStartMs(dueAt, dayStartHour);
    const next = (days.get(day) ?? 0) + delta;
    if (next > 0) days.set(day, next);
    else days.delete(day);
  }
  if (list) {
    const ranges = list
      .filter(c => c.high > c.low)
      .map(c => ({
        from: offsetStudyDayStart(c.baseNow, dayStartHour, c.low),
        to: offsetStudyDayStart(c.baseNow, dayStartHour, c.high + 1),
      }))
      .sort((a, b) => a.from - b.from);
    const merged: typeof ranges = [];
    for (const range of ranges) {
      const last = merged[merged.length - 1];
      if (last && last.to >= range.from) last.to = Math.max(last.to, range.to);
      else merged.push(range);
    }
    for (const item of queryBatchLoadCounts(ctx.store.repository, merged)) adjust(item.deckId, item.dueAt, item.count);
    for (const { row, deckId } of list) {
      pending.add(row.id);
      if (row.eligible === 1) adjust(deckId, row.due_at, -1);
    }
    // 可调窗口窄的先排，宽度相同先排短间隔，最后沿用稳定卡号顺序。
    list.sort((a, b) => a.high - a.low - (b.high - b.low) || a.algorithmIntervalDays - b.algorithmIntervalDays);
  }
  let index = 0,
    pageEnd = 0;
  let related: ReturnType<typeof queryBatchRelated> | undefined;
  for (const { row, state, dates, deckId, algorithmIntervalDays, drawDays, baseNow, maximumDays, low, high } of list ??
    candidates()) {
    // 单点窗口不比较关联距离。排序后所有可调卡连续，按 128 张取一页，用完释放。
    if (list && high > low && index >= pageEnd) {
      pageEnd = index + 128;
      related = queryBatchRelated(
        ctx.store.repository,
        list.slice(index, pageEnd).map(item => item.row.id),
      );
    }
    index++;
    let actualDays = Math.max(1, Math.round(algorithmIntervalDays));
    // 关闭均衡时保留原始算法日。独立抖动只在最大间隔以内调整实际日。
    let algorithmDays = actualDays;
    if (loadBalanceEnabled || (settings.reviewFuzz && actualDays <= maximumDays && high > low)) {
      const resolution = ctx.pool.resolveReviewInterval(String(row.id), deckId, {
        algorithmIntervalDays: drawDays,
        minimumDays: 1,
        maximumDays,
        baseNow,
        currentNow: batchDay,
        batch: list ? { pending, loads, planned, related: related?.get(row.id) ?? [], size: list.length } : undefined,
        reps: Number(state.reps ?? 0),
        // 只有被负载统计覆盖（enabled=1 AND eligible=1 AND stage=2）的旧到期桶才计入过负载，
        // 与 queryBatchLoadCounts 口径一致；否则不扣减他人负载。
        excludeDueAt: Number(row.eligible) === 1 ? Number(row.due_at) : null,
      });
      actualDays = resolution.actualIntervalDays;
      if (loadBalanceEnabled) algorithmDays = resolution.algorithmRoundedDays;
    }
    const due = offsetStudyDayStart(baseNow, dayStartHour, actualDays);
    preview?.push({ id: row.id, deckId, kind: 'planned', beforeDueAt: row.due_at, afterDueAt: due });
    if (list) {
      planned?.set(row.id, due);
      pending.delete(row.id);
      if (row.eligible === 1) adjust(deckId, due, 1);
    }
    const finalIntervalDays = studyDayInterval(baseNow, due, dayStartHour);
    const fields = algorithmStateFields({
      algorithmIntervalDays,
      algorithmDays,
      algorithmDueAt: offsetStudyDayStart(baseNow, dayStartHour, algorithmDays),
    });
    if (
      Number(row.due_at) === due &&
      dates.due === due &&
      state.finalIntervalDays === finalIntervalDays &&
      state.algorithmIntervalDays === algorithmIntervalDays &&
      state.algorithmRoundedDays === algorithmDays &&
      state.algorithmDueAt === fields.algorithmDueAt
    )
      continue;
    state.dueAt = new Date(due).toISOString();
    state.finalIntervalDays = finalIntervalDays;
    Object.assign(state, fields);
    write({ id: row.id, deckId, due, state: JSON.stringify(state) });
  }
}

function applyChange(ctx: LifecycleEnv, { id, due, state }: Change, now: number) {
  const db = ctx.store.repository;
  const before = readSchedule(db, id);
  updateRescheduledReviewCard(db, id, due, state, now);
  const after = readSchedule(db, id);
  if (before && after)
    recordStudyChange(db, id, now, before, after, { id: 'reschedule-' + id + '-' + now, kind: 'fsrs', at: now });
}

/** 逐卡复核归属、状态与到期值后写入；单组确认与批量组提交共用，须在调用方事务内执行。 */
export function applyBatchChanges(ctx: LifecycleEnv, changes: Change[], now: number) {
  const seen = new Set<string>();
  for (const change of changes) {
    const row = ctx.store.getRawReviewCardRow(change.id);
    if (
      seen.has(change.id) ||
      !row ||
      row.review_deck_id !== change.deckId ||
      row.stage !== 2 ||
      !row.enabled ||
      !Number.isFinite(change.due) ||
      Date.parse(JSON.parse(change.state).dueAt) !== change.due
    )
      throw Error(t('预览已失效，请重新预览。'));
    seen.add(change.id);
    applyChange(ctx, change, now);
  }
}

export function rescheduleCards(ctx: LifecycleEnv, folderId: string | null): number {
  return ctx.store.repository.transaction(() => {
    const now = ctx.now();
    let changed = 0;
    calculate(ctx, folderId, now, change => {
      applyChange(ctx, change, now);
      changed++;
    });
    return changed;
  });
}

export function planReschedule(ctx: LifecycleEnv, folderId: string | null, now: number, decks: string[]) {
  const rows: ReschedulePreviewRow[] = [];
  const changes: Change[] = [];
  calculate(ctx, folderId, now, change => changes.push(change), rows, new Set(decks));
  const summary = summarizeReschedulePreview(rows, now, ctx.pool.getSettings().dayStartHour, decks);
  return {
    summary,
    changes,
    apply(at: number) {
      applyBatchChanges(ctx, changes, at);
    },
  };
}
