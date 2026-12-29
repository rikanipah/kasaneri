/** 优先度换档只作用于生成该周期的同一评价。两条同步流到达顺序互不依赖。 */
import { callRustDomain } from '../../core/rust-core';
import type { CardContent, Repository } from '../../core/model';
import type { TodoCycle } from '../../core/todo-cycle';
import { isDirtyNode, readLocalVersionRow, readPendingSyncOps, readReadingState } from '../store';

type Adjustment = NonNullable<CardContent['todoAdjustment']>;
type Saved = { event: string; cycle: TodoCycle };

export function canonicalAdjustment(adjustment: Adjustment): Adjustment {
  return callRustDomain<Adjustment>('planContentAdjustmentCanonical', { adjustment });
}

export function validAdjustment(value: CardContent): boolean {
  return callRustDomain<{ valid: boolean }>('planContentAdjustmentValid', { value }).valid;
}

type AdjustmentReader = Readonly<Pick<Repository, 'ascendingTodoPriority' | 'getSetting'>> &
  Parameters<typeof readReadingState>[0] & {
    readonly reading: Pick<Repository['reading'], 'lastTodoEvent'>;
  };
type AdjustmentWriter = AdjustmentReader &
  Pick<Repository, 'getNode' | 'setSetting'> & {
    readonly reading: Pick<Repository['reading'], 'retimeTodo'>;
  };
type AdjustmentTransaction = AdjustmentWriter &
  Pick<Repository, 'transaction'> &
  Parameters<typeof readPendingSyncOps>[0] &
  Parameters<typeof isDirtyNode>[0] &
  Parameters<typeof readLocalVersionRow>[0];

type ApplyInput = {
  ascending: boolean;
  value: CardContent;
  node: { priority: number | null } | null;
  state: ReturnType<typeof readReadingState> | null;
  log: ReturnType<AdjustmentReader['reading']['lastTodoEvent']> | null;
  saved: unknown;
};
type ApplyPlan =
  | { write: false }
  | { write: true; setting: { event: string; cycle: TodoCycle }; due: number; interval: number };

function applyFacts(db: AdjustmentWriter, id: string, value: CardContent): Omit<ApplyInput, 'ascending' | 'value'> {
  const node = db.getNode(id);
  const state = readReadingState(db, id) ?? null;
  const at = value.todoAdjustment?.at;
  const log = typeof at === 'number' ? (db.reading.lastTodoEvent(id, at) ?? null) : null;
  const saved = db.getSetting('todoAdjustment:' + id) ?? null;
  return { node: node ? { priority: node.priority } : null, state, log, saved };
}

export function captureAdjustment(db: AdjustmentReader, id: string, priority: number | null) {
  if (!db.ascendingTodoPriority) return;
  const saved = db.getSetting('todoAdjustment:' + id) as Saved | null;
  const state = readReadingState(db, id) ?? null;
  const at = saved && typeof saved === 'object' ? (saved.cycle as { at?: unknown } | undefined)?.at : undefined;
  const entry = typeof at === 'number' ? (db.reading.lastTodoEvent(id, at) ?? null) : null;
  const value = callRustDomain<{ value: { todoAdjustment: Adjustment } | null }>('planContentAdjustmentCapture', {
    ascending: db.ascendingTodoPriority,
    saved: saved ?? null,
    priority,
    state,
    entry,
  }).value;
  return value ?? undefined;
}

export function applyAdjustment(db: AdjustmentWriter, id: string, value: CardContent) {
  if (!db.ascendingTodoPriority) return;
  const plan = callRustDomain<ApplyPlan>('planContentAdjustmentApply', {
    ascending: db.ascendingTodoPriority,
    value,
    ...applyFacts(db, id, value),
  });
  if (!plan.write) return;
  db.setSetting('todoAdjustment:' + id, plan.setting);
  db.reading.retimeTodo(id, plan.due, plan.interval);
}

// 先到的内容版本本身就是重试依据，不另设永久等待队列，不处理本地尚未保存的修改。
export function reconcileAdjustments<T>(
  db: AdjustmentTransaction,
  apply: () => T,
  incoming?: readonly { kind: string; nodeId: string }[],
): T {
  if (!db.ascendingTodoPriority) return apply();
  return db.transaction(() => {
    const ops =
      incoming ?? readPendingSyncOps(db).map(row => JSON.parse(row.value) as { kind: string; nodeId: string });
    const result = apply();
    const seen = new Set<string>();
    const items: Array<{ id: string } & ApplyInput> = [];
    for (const op of ops) {
      if (op?.kind !== 'reading' || typeof op.nodeId !== 'string' || seen.has(op.nodeId)) continue;
      seen.add(op.nodeId);
      if (isDirtyNode(db, op.nodeId)) continue;
      const row = readLocalVersionRow(db, op.nodeId);
      const value = row && (JSON.parse(row.value) as CardContent | null);
      if (value?.todoAdjustment) {
        items.push({
          id: op.nodeId,
          ascending: db.ascendingTodoPriority,
          value,
          ...applyFacts(db, op.nodeId, value),
        });
      }
    }
    if (!items.length) return result;
    const payload = items.map(item => ({
      ascending: item.ascending,
      value: item.value,
      node: item.node,
      state: item.state,
      log: item.log,
      saved: item.saved,
    }));
    const { plans } = callRustDomain<{ plans: ApplyPlan[] }>('planContentAdjustmentApplyBatch', {
      items: payload,
    });
    plans.forEach((plan, index) => {
      if (!plan.write) return;
      const id = items[index]?.id;
      if (id === undefined) return;
      db.setSetting('todoAdjustment:' + id, plan.setting);
      db.reading.retimeTodo(id, plan.due, plan.interval);
    });
    return result;
  });
}
