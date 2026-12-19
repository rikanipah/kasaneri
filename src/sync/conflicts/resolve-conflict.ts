/** 记录和交换排程裁决，校验旧冲突并应用选择结果。 */
import {
  legacyPauseSuccessor,
  orderEnrollmentDecisions,
  acceptLegacyRejoin,
  retiredConflict,
  reconciledRejoin,
} from '../op-reducers';
import { isDeepStrictEqual as equal } from 'node:util';
import { archiveScheduleConflict, scheduleConflictFile, type StoredScheduleConflict } from './conflict-store';
import { t } from '../../core/i18n';
import type { Repository } from '../../core/model';
import { applyLeechEffect, collectSyncOps, syncedReviewColumns, type SyncConflict, type SyncOp } from '../op-reducers';
import { parseSchedule, readSchedule, sameSchedule, selectStudyChange, studyChangePrefix } from '../op-reducers';
import type { SyncConflictChoice, SyncConflictResolution } from '../../core/model';

export const conflictResolutionKey = (file: string) => `syncResolution:${file}` as const;
export const isConflictFile = (file: unknown): file is string =>
  typeof file === 'string' && /^[0-9TZ-]+_[a-f0-9]{20}\.json$/.test(file);
export interface SyncDecision {
  pair: [string, string];
  operationId: string;
  at: number;
  round?: number;
}
export const isStudyDecision = (item: SyncDecision) => item.pair.some(id => id.startsWith(studyChangePrefix));
const prefix = 'syncDecision:';
const pairOf = (left: string, right: string): [string, string] => (left < right ? [left, right] : [right, left]);
const decisionKey = (pair: [string, string]) => `${prefix}${JSON.stringify(pair)}` as const;
const roundOf = (decision: SyncDecision) => decision.round ?? 0;
const disputeKey = (pair: [string, string], selected: string, round: number) =>
  `syncDecisionDispute:${JSON.stringify(round ? [...pair, selected, round] : [...pair, selected])}` as const;
type DecisionReader = { getSetting(key: ReturnType<typeof decisionKey> | ReturnType<typeof disputeKey>): unknown };
function activeDispute(
  repository: DecisionReader,
  current: SyncDecision,
): { local: SyncDecision; incoming: SyncDecision } | null {
  const other = current.pair.find(id => id !== current.operationId);
  return other
    ? (repository.getSetting(disputeKey(current.pair, other, roundOf(current))) as {
        local: SyncDecision;
        incoming: SyncDecision;
      } | null)
    : null;
}
export function syncDecisionFor(repository: DecisionReader, conflict: SyncConflict): SyncConflictResolution | null {
  if (!conflict?.local?.id || !conflict?.incoming?.id) return null;
  const decision = repository.getSetting(
    decisionKey(pairOf(conflict.local.id, conflict.incoming.id)),
  ) as SyncDecision | null;
  if (!decision) return null;
  return {
    choice: decision.operationId === conflict.local.id ? 'local' : 'incoming',
    at: decision.at,
    operationId: decision.operationId,
  };
}
export function collectSyncDecisions(repository: {
  readonly sync: { listSettingsByGlob(pattern: 'syncDecision:*'): string[] };
}): SyncDecision[] {
  return repository.sync.listSettingsByGlob('syncDecision:*').map(raw => JSON.parse(raw));
}
export function syncDecisionDispute(
  repository: DecisionReader,
  conflict: SyncConflict,
): { local: SyncDecision; incoming: SyncDecision } | null {
  if (!conflict?.local?.id || !conflict?.incoming?.id) return null;
  const pair = pairOf(conflict.local.id, conflict.incoming.id);
  const current = repository.getSetting(decisionKey(pair)) as SyncDecision | null;
  return current ? activeDispute(repository, current) : null;
}

function reviewSchedule(state: string) {
  const parsed = JSON.parse(state);
  const due = Date.parse(parsed?.dueAt ?? parsed?.due);
  const stage = Number(parsed?.state);
  if (!Number.isFinite(due) || ![0, 1, 2, 3].includes(stage)) throw Error(t('冲突中的复习排程不完整。'));
  return { state, due, stage };
}
function readingSchedule(state: unknown): number[] {
  const row =
    state && typeof state === 'object'
      ? (state as { [K in 'due_at' | 'interval_ms' | 'reps' | 'last_read_at' | 'enabled']?: unknown })
      : null;
  const values = (['due_at', 'interval_ms', 'reps', 'last_read_at', 'enabled'] as const).map(key => row?.[key]);
  if (values.some(value => typeof value !== 'number' || !Number.isFinite(value)))
    throw Error(t('冲突中的阅读排程不完整。'));
  return values as number[];
}

// 冲突双方的排程选择与裁决存档分权，远端裁决不允许写本地选择记录。
function selectionAccess(db: Repository) {
  return {
    getNode: (id: string) => db.getNode(id),
    reconciledRejoin: reconciledRejoin.bind(null, db),
    selectStudyChange: selectStudyChange.bind(null, db),
    applyLeechEffect: applyLeechEffect.bind(null, db),
    syncedReviewColumns: syncedReviewColumns.bind(null, db),
    getReviewSchedule: (id: string) => db.sync.getReviewSchedule(id),
    getReadingState: (id: string) => db.sync.getReadingState(id),
    getReviewEnabled: (id: string) => db.sync.getReviewEnabled(id),
    updateReviewSchedule: (...args: Parameters<Repository['sync']['updateReviewSchedule']>) =>
      db.sync.updateReviewSchedule(...args),
    updateReadingSchedule: (...args: Parameters<Repository['sync']['updateReadingSchedule']>) =>
      db.sync.updateReadingSchedule(...args),
  };
}

type DecisionKey = ReturnType<typeof decisionKey>;
type DisputeKey = ReturnType<typeof disputeKey>;
type ResolutionKey = ReturnType<typeof conflictResolutionKey>;

function commonAccess(db: Repository) {
  return {
    transaction: <T>(run: () => T) => db.transaction(run),
    selection: selectionAccess(db),
    collectSyncOps: collectSyncOps.bind(null, db),
    saveDecision: (key: DecisionKey, event: SyncDecision) => db.setSetting(key, event),
  };
}

function incomingAccess(db: Repository) {
  return {
    ...commonAccess(db),
    getSetting: (key: DecisionKey | DisputeKey) => db.getSetting(key),
    orderEnrollmentDecisions: <T extends { pair: string[]; operationId: string }>(values: T[]) =>
      orderEnrollmentDecisions(db, values),
    saveDispute: (key: DisputeKey, value: { local: SyncDecision; incoming: SyncDecision }) => db.setSetting(key, value),
  };
}

function localAccess(db: Repository) {
  return {
    ...commonAccess(db),
    getSetting: (key: DecisionKey | DisputeKey | ResolutionKey) => db.getSetting(key),
    saveResolution: (key: ResolutionKey, value: SyncConflictResolution) => db.setSetting(key, value),
    retiredConflict: retiredConflict.bind(null, db),
    acceptLegacyRejoin: acceptLegacyRejoin.bind(null, db),
    archiveScheduleConflict: archiveScheduleConflict.bind(null, db),
  };
}

export type IncomingDecisionAccess = ReturnType<typeof incomingAccess>;
export type LocalResolutionAccess = ReturnType<typeof localAccess>;

function applySelection(
  repository: ReturnType<typeof selectionAccess>,
  incoming: SyncOp,
  local: SyncOp,
  selected: SyncOp,
): void {
  const node = repository.getNode(incoming.nodeId);
  if (!node || node.kind === 'folder') throw Error(t('卡片已删除。'));
  if (incoming.kind === 'schedule') {
    if (repository.reconciledRejoin(incoming, local)) throw Error(t('卡片的排程已变化，旧冲突不能覆盖。'));
    repository.selectStudyChange(incoming, local, selected);
    return;
  }
  const choice = selected.id === local.id ? 'local' : 'incoming';
  if (incoming.kind === 'fsrs') {
    const current = repository.getReviewSchedule(node.id);
    const onDevice = reviewSchedule(local.afterState);
    const fromPeer = reviewSchedule(incoming.afterState);
    const matches = (value: ReturnType<typeof reviewSchedule>) =>
      current?.state === value.state && current.due_at === value.due && current.stage === value.stage;
    if (node.kind !== 'cloze' || (!matches(onDevice) && !matches(fromPeer)))
      throw Error(t('卡片的复习排程已变化，旧冲突不能覆盖。'));
    const next = choice === 'local' ? onDevice : fromPeer;
    const currentOp = matches(onDevice) ? local : incoming;
    if (currentOp.id !== selected.id) repository.applyLeechEffect(currentOp, 'previous');
    const cols = repository.syncedReviewColumns(JSON.parse(next.state), selected.reviewedAt, next.due);
    repository.updateReviewSchedule({
      nodeId: node.id,
      state: next.state,
      dueAt: next.due,
      stage: cols.stage,
      dayLearning: cols.dayLearning,
      learningStep: cols.learningStep,
      algorithmVersion: selected.algorithmVersion ?? null,
      updatedAt: Date.now(),
    });
    repository.applyLeechEffect(selected);
  } else if (incoming.kind === 'reading') {
    const current = repository.getReadingState(node.id);
    const reviewEnabled = repository.getReviewEnabled(node.id);
    if (!current || (node.kind === 'cloze' && reviewEnabled)) throw Error(t('卡片的推送方式已改变。'));
    const onDevice = readingSchedule(JSON.parse(local.afterState));
    const fromPeer = readingSchedule(JSON.parse(incoming.afterState));
    const actual = readingSchedule(current);
    const matches = (value: number[]) => value.every((item, index) => item === actual[index]);
    if (!matches(onDevice) && !matches(fromPeer)) throw Error(t('卡片的阅读排程已变化，旧冲突不能覆盖。'));
    const next = choice === 'local' ? onDevice : fromPeer;
    repository.updateReadingSchedule(next, node.id);
  } else throw Error(t('无法识别冲突类型。'));
}

export function applySyncDecisions(db: Repository, values: unknown): { applied: number; errors: string[] } {
  return applyDecisions(incomingAccess(db), values);
}

function applyDecisions(repository: IncomingDecisionAccess, values: unknown) {
  if (!Array.isArray(values) || values.length > 200) throw Error(t('同步选择批次无效。'));
  const errors: string[] = [];
  let applied = 0;
  for (const value of repository.orderEnrollmentDecisions(values)) {
    try {
      if (
        !Array.isArray(value?.pair) ||
        value.pair.length !== 2 ||
        !value.pair.every((id: unknown) => typeof id === 'string' && /^[\w:-]{8,80}$/.test(id)) ||
        value.pair[0] === value.pair[1] ||
        !value.pair.includes(value.operationId) ||
        !Number.isFinite(value.at) ||
        value.at <= 0 ||
        (value.round !== undefined && (!Number.isSafeInteger(value.round) || value.round < 0))
      )
        throw Error(t('同步选择格式无效。'));
      const pair = pairOf(value.pair[0], value.pair[1]),
        key = decisionKey(pair);
      const event: SyncDecision = { pair, operationId: value.operationId, at: value.at, round: value.round ?? 0 };
      repository.transaction(() => {
        const current = repository.getSetting(key) as SyncDecision | null;
        if (current) {
          if (roundOf(current) > roundOf(event)) return;
          if (roundOf(current) === roundOf(event)) {
            if (current.operationId === event.operationId) return;
            const conflictKey = disputeKey(pair, event.operationId, roundOf(event));
            if (!repository.getSetting(conflictKey))
              repository.saveDispute(conflictKey, { local: current, incoming: event });
            return;
          }
        }
        const logs = repository.collectSyncOps(pair);
        const selected = logs.find(op => op.id === event.operationId);
        const other = logs.find(op => op.id !== event.operationId);
        if (
          !selected ||
          !other ||
          selected.nodeId !== other.nodeId ||
          selected.kind !== other.kind ||
          selected.undoneAt ||
          other.undoneAt
        )
          throw Error(t('双方原始操作尚未齐全，或其中一条已撤销。'));
        applySelection(repository.selection, selected, other, selected);
        repository.saveDecision(key, event);
        applied++;
      });
      const current = repository.getSetting(key) as SyncDecision | null;
      if (current && roundOf(current) === roundOf(event) && current.operationId !== event.operationId)
        errors.push(t('两端选择不同，已保留双方选择，请在冲突详情再次选择。'));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { applied, errors: [...new Set(errors)] };
}

export function supersededPause(
  repository: Parameters<typeof legacyPauseSuccessor>[0] &
    DecisionReader & { getSetting(key: `syncConflictRecord:${string}`): unknown },
  conflict: SyncConflict,
): boolean {
  try {
    const next = legacyPauseSuccessor(repository, conflict);
    if (!next) return false;
    const { incoming, local } = next;
    const pair = pairOf(incoming.id, local.id);
    const decision = repository.getSetting(decisionKey(pair)) as SyncDecision | null;
    if (
      !decision ||
      !equal(decision.pair, pair) ||
      decision.operationId !== incoming.id ||
      !Number.isSafeInteger(roundOf(decision)) ||
      roundOf(decision) < 0 ||
      !Number.isFinite(decision.at) ||
      decision.at <= 0 ||
      activeDispute(repository, decision)
    )
      return false;
    const detail = {
      ...conflict,
      incoming,
      local,
      opId: incoming.id,
      opAt: incoming.reviewedAt,
      localAt: local.reviewedAt,
    };
    const file = scheduleConflictFile(detail);
    const record = repository.getSetting(`syncConflictRecord:${file}`) as StoredScheduleConflict | null;
    const chosen = repository.getSetting(conflictResolutionKey(file)) as SyncConflictResolution | null;
    return (
      record?.archived === true &&
      record.file === file &&
      record.at === incoming.reviewedAt &&
      equal(record.detail, detail) &&
      chosen?.choice === 'incoming' &&
      chosen.at === decision.at &&
      chosen.operationId === incoming.id
    );
  } catch {
    return false;
  }
}

type ActivityReader = { readonly sync: Pick<Repository['sync'], 'getReviewState' | 'getReadingLastReadAt'> };
type ConflictReader = ActivityReader & {
  readonly sync: Pick<Repository['sync'], 'getReviewSchedule' | 'getReadingScheduleSummary'>;
} & Parameters<typeof retiredConflict>[0] &
  Parameters<typeof reconciledRejoin>[0] &
  Parameters<typeof supersededPause>[0];

export function isObsoleteConflict(repository: ConflictReader, conflict: SyncConflict): boolean {
  const incoming = conflict?.incoming,
    local = conflict?.local;
  const nodeId = String(conflict?.nodeId || '');
  if (!nodeId || !incoming) return false;
  if (retiredConflict(repository, nodeId, incoming.id, local?.id)) return true;
  if (local && incoming.kind === 'schedule' && reconciledRejoin(repository, incoming, local)) return true;
  if (!local || incoming.kind !== local.kind) return false;
  if (incoming.kind === 'schedule' && supersededPause(repository, conflict)) return true;
  const at = Number(conflict.opAt || ('at' in conflict ? (conflict as { at?: number }).at : 0) || 0);

  if (incoming.kind === 'schedule') {
    const current = readSchedule(repository, nodeId);
    if (!current) return false;
    let a, b;
    try {
      a = parseSchedule(local.afterState);
      b = parseSchedule(incoming.afterState);
    } catch {
      return false;
    }
    if (sameSchedule(current, a) || sameSchedule(current, b)) return false;
    return latestCardActivity(repository, nodeId) > at;
  }

  if (incoming.kind === 'fsrs') {
    const row = repository.sync.getReviewSchedule(nodeId);
    if (!row) return false;
    const matches = (state: string) => {
      try {
        const value = reviewSchedule(state);
        return (
          row.state === value.state && Number(row.due_at) === value.due && Number(row.stage) === Number(value.stage)
        );
      } catch {
        return false;
      }
    };
    if (matches(local.afterState) || matches(incoming.afterState)) return false;
    return latestCardActivity(repository, nodeId) > at;
  }

  if (incoming.kind === 'reading') {
    const row = repository.sync.getReadingScheduleSummary(nodeId);
    if (!row) return false;
    const actual = readingSchedule(row);
    const matches = (state: string) => {
      try {
        return readingSchedule(JSON.parse(state)).every((item, index) => item === actual[index]);
      } catch {
        return false;
      }
    };
    if (matches(local.afterState) || matches(incoming.afterState)) return false;
    return Number(row.last_read_at || 0) > at;
  }

  return false;
}

function latestCardActivity(repository: ActivityReader, nodeId: string): number {
  let review = 0,
    reading = 0;
  try {
    const stateValue = repository.sync.getReviewState(nodeId);
    const state = JSON.parse(String(stateValue || '{}'));
    review = state?.lastReviewAt ? Date.parse(String(state.lastReviewAt)) : 0;
  } catch {
    review = 0;
  }
  try {
    reading = repository.sync.getReadingLastReadAt(nodeId);
  } catch {
    reading = 0;
  }
  return Math.max(Number.isFinite(review) ? review : 0, reading);
}

export function resolveSyncConflict(
  repository: Repository,
  file: string,
  conflict: SyncConflict,
  choice: SyncConflictChoice,
): SyncConflictResolution {
  return resolveLocal(localAccess(repository), file, conflict, choice);
}

function resolveLocal(
  repository: LocalResolutionAccess,
  file: string,
  conflict: SyncConflict,
  choice: SyncConflictChoice,
): SyncConflictResolution {
  if (conflict?.incoming && repository.retiredConflict(conflict.nodeId, conflict.incoming.id, conflict.local?.id))
    throw Error(t('卡片已清除算法数据，旧请求已失效。'));
  if (!isConflictFile(file) || !['local', 'incoming'].includes(choice)) throw Error(t('冲突选择无效。'));
  const incoming = conflict?.incoming,
    local = conflict?.local;
  if (
    !incoming ||
    !local ||
    incoming.id === local.id ||
    incoming.kind !== local.kind ||
    incoming.nodeId !== conflict.nodeId ||
    local.nodeId !== conflict.nodeId
  )
    throw Error(t('这份记录缺少双方原始操作，无法应用。'));
  return repository.transaction(() => {
    const key = conflictResolutionKey(file);
    const previous = repository.getSetting(key) as SyncConflictResolution | null;
    const selected = choice === 'local' ? local : incoming;
    const pair = pairOf(local.id, incoming.id),
      sharedKey = decisionKey(pair);
    const shared = repository.getSetting(sharedKey) as SyncDecision | null;
    const reselect = shared && activeDispute(repository, shared);
    if (shared && !reselect) {
      if (shared.operationId !== selected.id) throw Error(t('这份冲突已经选择过。'));
      return { choice, at: shared.at, operationId: shared.operationId };
    }
    if (!shared && previous && previous.operationId !== selected.id) throw Error(t('这份冲突已经选择过。'));
    const logs = repository.collectSyncOps([incoming.id, local.id]);
    const isCurrent = (op: SyncOp) =>
      logs.some(
        row =>
          row.id === op.id &&
          row.kind === op.kind &&
          row.nodeId === op.nodeId &&
          row.afterState === op.afterState &&
          row.reviewedAt === op.reviewedAt &&
          !row.undoneAt,
      );
    if (!isCurrent(incoming) || !isCurrent(local)) throw Error(t('原始操作已改变或撤销，无法应用。'));
    if (!previous || reselect) {
      const accepted =
        !shared &&
        !previous &&
        choice === 'incoming' &&
        incoming.kind === 'schedule' &&
        repository.selection.getNode(incoming.nodeId)?.kind === 'cloze' &&
        repository.acceptLegacyRejoin(file, conflict);
      if (!accepted) applySelection(repository.selection, incoming, local, selected);
    }
    const result = !reselect && previous ? previous : { choice, at: Date.now(), operationId: selected.id };
    repository.saveResolution(key, result);
    repository.archiveScheduleConflict(file, '已选择');
    repository.saveDecision(sharedKey, {
      pair,
      operationId: selected.id,
      at: result.at,
      round: shared ? roundOf(shared) + 1 : 0,
    });
    return result;
  });
}
