/** 提交阅读动作的状态、阅读日志和标签变化。 */
import type { DomainRepository, Material } from '../core/model';
import { t } from '../core/i18n';
import { offsetStudyDayStart } from '../core/study-day';
import { pendingDays, type TodoOrigin } from '../core/todo-cycle';
import { pushSchedule, type PushContext } from './push';
import type { readSchedule } from '../sync/op-reducers';

export interface PushSyncPort {
  appendReadingOp: (eventId: string) => void;
  readSchedule: (id: string) => ReturnType<typeof readSchedule>;
  recordTagChange: (
    id: string,
    at: number,
    before: NonNullable<ReturnType<typeof readSchedule>>,
    after: NonNullable<ReturnType<typeof readSchedule>>,
  ) => void;
}

export type ReadingActionContext = PushContext & {
  readonly repository: {
    readonly reading: Readonly<
      Pick<
        DomainRepository['reading'],
        'applyReadingProgress' | 'clearPendingExcerptGrade' | 'insertReadingLog' | 'clearBuriedState'
      >
    >;
  };
  readonly sync?: PushSyncPort;
};

type Row = { due_at: number; interval_ms: number; reps: number };
export type ReadingAction = 'read' | 'later' | 'soon' | 'dismiss';

export interface ReadingActionInput {
  node: Material;

  before: Row;
  action: ReadingAction;
  eventId: string;
  now: number;
  source?: 'push' | 'tree';
}

export function applyDirectExcerpt(
  repository: {
    getSetting(key: `todoOrigin:${string}`): unknown;
    readonly reading: Readonly<Pick<DomainRepository['reading'], 'applyDirectExcerptPendingGrade'>>;
  },
  settings: { readonly dayStartHour: number },
  input: { sourceId: string; childId: string; now: number },
): boolean {
  const origin = repository.getSetting(`todoOrigin:${input.sourceId}`) as TodoOrigin | null;
  const days = pendingDays(origin?.pending);
  const dueAt = offsetStudyDayStart(input.now, settings.dayStartHour, days);
  return repository.reading.applyDirectExcerptPendingGrade({
    sourceId: input.sourceId,
    childId: input.childId,
    dueAt,
    intervalMs: days * 86400000,
    now: input.now,
  });
}

export function applyReadingAction(context: ReadingActionContext, input: ReadingActionInput): void {
  const { node, before, action, eventId, now, source } = input;
  if (!['read', 'later', 'soon', 'dismiss'].includes(action)) throw Error(t('阅读操作无效。'));
  if (action === 'soon') return;
  const repository = context.repository;
  const schedule =
    action === 'dismiss'
      ? { dueAt: Number(before.due_at), interval: Number(before.interval_ms), reps: Number(before.reps) }
      : pushSchedule(context, node.id, before, action, now);
  const after = repository.reading.applyReadingProgress({
    nodeId: node.id,
    dueAt: schedule.dueAt,
    interval: schedule.interval,
    reps: schedule.reps,
    now,
    enabled: action === 'dismiss' ? 0 : 1,
  });
  repository.reading.clearPendingExcerptGrade(node.id);
  repository.reading.insertReadingLog({
    eventId,
    nodeId: node.id,
    now,
    action,
    beforeJson: JSON.stringify(before),
    afterJson: JSON.stringify({
      ...after,
      ...('todo' in schedule ? { todo: schedule.todo } : {}),
      source: source ?? 'push',
    }),
  });
  context.sync?.appendReadingOp(eventId);
  const tagsBefore = context.sync?.readSchedule(node.id) ?? null;
  repository.reading.clearBuriedState(node.id);
  const tagsAfter = context.sync?.readSchedule(node.id) ?? null;
  if (tagsBefore && tagsAfter) context.sync?.recordTagChange(node.id, now, tagsBefore, tagsAfter);
}

export function setReadingPosition(
  repository: { readonly reading: Readonly<Pick<DomainRepository['reading'], 'updateReadingPosition'>> },
  id: string,
  position: number,
): void {
  if (!Number.isFinite(position) || position < 0) throw Error(t('阅读位置无效。'));
  if (!repository.reading.updateReadingPosition(id, Math.min(100000000, Math.floor(position))))
    throw Error(t('卡片不存在。'));
}
