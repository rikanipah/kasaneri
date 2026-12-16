/** 显式清除事件的最后一次清除身份聚合：只输出卡片 ID、清除时间与清除类型。 */

/** 唯一被承认的清除操作类型。 */
export const clearEventType = 'clearMemoryHistory';

/** 调用方提供的显式用户清除动作；全部字段由调用方保证可信，本函数不校验来源真实性。 */
export type ClearEvent = {
  readonly cardId: string;
  readonly eventId: string;
  readonly order: number;
  readonly time: number;
  readonly type: string;
  readonly explicitUser: boolean;
};

/** 清除快照只含三项身份，不复制事件 ID、顺序、正文、历史或评分。 */
export type ClearSnapshot = {
  readonly cardId: string;
  readonly time: number;
  readonly type: string;
};

export type ClearIdentityConflictReason =
  | 'anonymous-card'
  | 'missing-identity'
  | 'reused-identity'
  | 'duplicate-order'
  | 'duplicate-time'
  | 'clock-reversal';

export type ClearIdentityConflict = {
  readonly cardId: string | null;
  readonly reason: ClearIdentityConflictReason;
  readonly eventIds: readonly string[];
};

export type ClearIdentityResult = {
  readonly snapshots: readonly ClearSnapshot[];
  readonly conflicts: readonly ClearIdentityConflict[];
};

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function sameEvent(a: ClearEvent, b: ClearEvent): boolean {
  return (
    a.cardId === b.cardId &&
    a.eventId === b.eventId &&
    a.order === b.order &&
    a.time === b.time &&
    a.type === b.type &&
    a.explicitUser === b.explicitUser
  );
}

/**
 * 以完整输入集重算每张卡最后一次显式清除的身份。
 * 输入顺序不作证据；顺序与时间只在同卡显式清除事件之间用于识别最后一次，
 * 不用于与评价事件做因果比较。任一身份证据不完整或自相矛盾时，该卡只报告冲突、不选结果。
 */
export function latestClearSnapshots(events: readonly ClearEvent[]): ClearIdentityResult {
  const conflicts: ClearIdentityConflict[] = [];
  const anonymous: string[] = [];
  const cleared: ClearEvent[] = [];

  for (const event of events ?? []) {
    if (!event || typeof event !== 'object') {
      anonymous.push('');
      continue;
    }
    if (event.type !== clearEventType || event.explicitUser !== true) continue;
    if (!isText(event.cardId)) {
      anonymous.push(isText(event.eventId) ? event.eventId : '');
      continue;
    }
    cleared.push(event);
  }
  if (anonymous.length) conflicts.push({ cardId: null, reason: 'anonymous-card', eventIds: [...anonymous].sort() });

  const byEvent = new Map<string, ClearEvent[]>();
  const blankIdCards = new Map<string, number>();
  for (const event of cleared) {
    if (!isText(event.eventId)) {
      blankIdCards.set(event.cardId, (blankIdCards.get(event.cardId) ?? 0) + 1);
      continue;
    }
    const list = byEvent.get(event.eventId) ?? [];
    list.push(event);
    byEvent.set(event.eventId, list);
  }

  const poisonedCards = new Set<string>();
  const poisonedEvents = new Map<string, string[]>();
  const markPoisoned = (cardId: string, eventId: string) => {
    poisonedCards.add(cardId);
    const list = poisonedEvents.get(cardId) ?? [];
    if (!list.includes(eventId)) list.push(eventId);
    poisonedEvents.set(cardId, list);
  };
  for (const [eventId, list] of byEvent) {
    const first = list[0];
    if (list.some(entry => !sameEvent(entry, first))) {
      for (const entry of list) markPoisoned(entry.cardId, eventId);
    }
  }

  const byCard = new Map<string, ClearEvent[]>();
  for (const event of cleared) {
    const list = byCard.get(event.cardId) ?? [];
    if (!list.some(entry => sameEvent(entry, event))) list.push(event);
    byCard.set(event.cardId, list);
  }

  const snapshots: ClearSnapshot[] = [];
  for (const cardId of [...byCard.keys()].sort()) {
    const list = byCard.get(cardId)!;
    const fail = (reason: ClearIdentityConflictReason, eventIds: readonly string[]) => {
      conflicts.push({ cardId, reason, eventIds: [...eventIds].sort() });
    };
    if (poisonedCards.has(cardId)) {
      fail('reused-identity', poisonedEvents.get(cardId) ?? []);
      continue;
    }
    if (blankIdCards.has(cardId)) {
      fail('missing-identity', []);
      continue;
    }
    const invalid = list.filter(entry => !isPositiveInteger(entry.order) || !isPositiveInteger(entry.time));
    if (invalid.length) {
      fail(
        'missing-identity',
        invalid.map(entry => (isText(entry.eventId) ? entry.eventId : '')),
      );
      continue;
    }
    const orders = new Map<number, string[]>();
    const times = new Map<number, string[]>();
    for (const entry of list) {
      orders.set(entry.order, [...(orders.get(entry.order) ?? []), entry.eventId]);
      times.set(entry.time, [...(times.get(entry.time) ?? []), entry.eventId]);
    }
    const duplicateOrder = [...orders.values()].find(ids => ids.length > 1);
    if (duplicateOrder) {
      fail('duplicate-order', duplicateOrder);
      continue;
    }
    const duplicateTime = [...times.values()].find(ids => ids.length > 1);
    if (duplicateTime) {
      fail('duplicate-time', duplicateTime);
      continue;
    }
    const sorted = [...list].sort((a, b) => a.order - b.order);
    let reversal = false;
    for (let index = 1; index < sorted.length; index += 1) {
      if (sorted[index].time <= sorted[index - 1].time) reversal = true;
    }
    if (reversal) {
      fail(
        'clock-reversal',
        sorted.map(entry => entry.eventId),
      );
      continue;
    }
    const last = sorted[sorted.length - 1];
    snapshots.push({ cardId, time: last.time, type: last.type });
  }

  return { snapshots, conflicts };
}
