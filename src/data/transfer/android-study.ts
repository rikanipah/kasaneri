/** 从离线快照恢复当前排程与可核对的历史事实。安卓没有的操作前快照不能作为桌面撤销依据。 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import type { TodoOrigin } from '../../core/todo-cycle';
import { recordMemoryEvent, validOrigin } from '../../sync/op-reducers';
import type { Repository } from '../database';
import { check, flag, key, number, object, type Row, rows, text } from './android-values';
import { reviewLogWriter } from './review-log-transfer';
import { restoreExcerptHistory } from './android-excerpt-history';

function reviewAlgorithm(raw: unknown) {
  check(raw === 'ts-fsrs/6.0.0:FSRS-6' || raw === 'ts-fsrs/6.0.0:FSRS-7');
  return raw;
}
function stamp(raw: unknown) {
  return number(Date.parse(text(raw)), 0, 8640000000000000);
}
function optional(raw: unknown) {
  return raw == null ? null : number(raw);
}
// 日内学习间隔以天的小数保存，复习次数与步数仍按整数校验。
function validIntervalDays(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}
function intervalDays(value: unknown) {
  check(validIntervalDays(value));
  return Number(value);
}
const FRESH_STATE_KEYS = new Set([
  'cardId',
  'state',
  'reps',
  'lapses',
  'learningStep',
  'scheduledDays',
  'stability',
  'stabilityFast',
  'difficulty',
  'dueAt',
  'lastReviewAt',
  'scheduleStatus',
  'dayLearning',
]);
function isResetClozeState(card: Row, raw: Row) {
  if (card.stage !== 0 || card.lapses !== 0) return false;
  const entries = new Map(Object.entries(raw));
  if (!entries.size) return true;
  for (const field of entries.keys()) if (!FRESH_STATE_KEYS.has(field)) return false;
  return (
    raw.state === 0 &&
    raw.reps === 0 &&
    raw.lapses === 0 &&
    raw.learningStep === 0 &&
    raw.scheduledDays === 0 &&
    raw.stability === 0 &&
    raw.difficulty === 0 &&
    raw.lastReviewAt === null &&
    stamp(raw.dueAt) === card.dueAt &&
    (!entries.has('stabilityFast') || entries.get('stabilityFast') === 0) &&
    (!entries.has('scheduleStatus') || entries.get('scheduleStatus') === 'new') &&
    (!entries.has('dayLearning') || entries.get('dayLearning') === 0)
  );
}
function isDueOverrideState(latest: Row, raw: Row, stage: number) {
  const current = new Map(Object.entries(raw));
  if (!current.size) return false;
  const prior = new Map(Object.entries(latest));
  const allowDayLearning = stage === 1 || stage === 3;
  const allowAlgorithmFields = stage === 2;
  for (const field of new Set([...prior.keys(), ...current.keys()])) {
    if (field === 'dueAt') {
      if (!prior.has(field) || !current.has(field)) return false;
      continue;
    }
    if (field === 'finalIntervalDays') {
      if (current.has(field) && !validIntervalDays(current.get(field))) return false;
      continue;
    }
    if (field === 'dayLearning' && allowDayLearning) {
      if (current.has(field) && current.get(field) !== 0 && current.get(field) !== 1) return false;
      continue;
    }
    if (allowAlgorithmFields && field === 'algorithmIntervalDays') {
      if (current.has(field) && !validIntervalDays(current.get(field))) return false;
      continue;
    }
    if (allowAlgorithmFields && field === 'algorithmRoundedDays') {
      const v = current.get(field);
      if (current.has(field) && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1)) return false;
      continue;
    }
    if (allowAlgorithmFields && field === 'algorithmDueAt') {
      if (current.has(field)) {
        const v = current.get(field);
        if (typeof v !== 'string') return false;
        const ms = Date.parse(v);
        if (!Number.isSafeInteger(ms) || ms < 0 || ms > 8640000000000000) return false;
      }
      continue;
    }
    if (!prior.has(field) || !current.has(field)) return false;
    if (!isDeepStrictEqual(prior.get(field), current.get(field))) return false;
  }
  return true;
}
function reviewState(raw: Row, id: string) {
  check(raw.cardId === id);
  number(raw.state, 0, 3);
  number(raw.reps);
  number(raw.lapses);
  intervalDays(raw.scheduledDays);
  number(raw.learningStep);
  check(Number.isFinite(raw.stability) && Number.isFinite(raw.difficulty));
  if ('stabilityFast' in raw) check(Number.isFinite(raw.stabilityFast));
  stamp(raw.dueAt);
  if (raw.lastReviewAt != null) stamp(raw.lastReviewAt);
}

export function androidSchedule(db: Repository, id: string, c: Row, decks: Map<string, Row>) {
  const reading = flag(c.readingEnabled);
  const enabled = flag(c.enabled);
  check(!(reading && enabled) && Array.isArray(c.tags));
  check(c.tags.includes('hold') === (c.retentionSource != null));
  if (c.retentionSource != null) check(!reading && !enabled);
  const due = number(c.readingDueAt ?? c.dueAt);
  const reps = number(c.readingReps ?? 0);
  const last = optional(c.readingLastAt);
  // 旧库可能没有待办起点，不能用当前设置补造历史起点。
  const origin = c.readingOrigin == null ? null : object(c.readingOrigin);
  if (origin) {
    check(validOrigin(origin as TodoOrigin));
    db.setSetting('todoOrigin:' + id, origin);
  }
  if (origin && !reps && last === null && !origin.paused) db.setSetting('todoStart:' + id, { due, origin });
  else db.setSetting('todoStartUnavailable:' + id, true);
  const folder = key(c.folderId ?? 'folder:unfiled');
  db.query(`INSERT INTO reading_state(node_id,due_at,interval_ms,reps,last_read_at,enabled,buried_until,folder_id,eligible)
 VALUES(?,?,?,?,?,?,?,?,?)`).run(
    id,
    due,
    number(c.readingIntervalMs ?? 0),
    reps,
    last,
    reading,
    number(c.readingBuriedUntil ?? 0),
    folder,
    reading,
  );
  // 回收站里的已删卡片不携带 state，按空排程状态处理。
  const raw: Row = c.state == null && c.trashAt != null && c.kind !== 'cloze' ? {} : object(c.state);
  const cloze = c.kind === 'cloze';
  if (!cloze) {
    check(!enabled);
    if (!Object.keys(raw).length) return;
    // 由检测卡改型后保留记忆和牌组，历史在 androidHistory 中与原评价交叉核对。
    check(c.answer === '' && !origin?.paused);
  }
  const deck = key(c.deckId ?? DEFAULT_REVIEW_DECK_ID);
  check(decks.has(deck));
  const at = number(c.dueAt);
  const state = Object.keys(raw).length
    ? raw
    : {
        cardId: id,
        state: 0,
        reps: 0,
        lapses: 0,
        learningStep: 0,
        scheduledDays: 0,
        stability: 0,
        difficulty: 0,
        dueAt: new Date(at).toISOString(),
        lastReviewAt: null,
        scheduleStatus: 'new',
        dayLearning: 0,
      };
  reviewState(state, id);
  check(c.stage === state.state && c.lapses === state.lapses);
  // 旧版已转待办的重学卡保留两个时间：队列到期与记忆状态到期，独立核对后原样写入。
  const delta = at - stamp(state.dueAt);
  check(delta === 0 || (cloze && !enabled && reading && c.stage === 3 && delta > 0 && delta <= 180000));
  db.query(`INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,
 buried_until,learning_step,day_learning,review_deck_id,reps,lapses,scheduled_days,folder_id,node_alive_cloze,eligible,last_review_at,stability,difficulty)
 VALUES(?,'fsrs',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id,
    reviewAlgorithm(c.algorithmVersion === undefined ? 'ts-fsrs/6.0.0:FSRS-6' : c.algorithmVersion),
    JSON.stringify(state),
    at,
    enabled,
    number(c.revision ?? 1),
    Date.now(),
    number(c.stage),
    number(c.buriedUntil ?? 0),
    number(state.learningStep),
    number(state.dayLearning ?? 0, 0, 1),
    deck,
    number(state.reps),
    number(c.lapses),
    intervalDays(state.scheduledDays),
    folder,
    Number(cloze),
    Number(cloze),
    state.lastReviewAt == null ? null : stamp(state.lastReviewAt),
    Number(state.stability),
    Number(state.difficulty),
  );
  if (deck !== DEFAULT_REVIEW_DECK_ID)
    recordMemoryEvent(db, {
      scope: 'review_deck_card',
      a: id,
      b: '__membership__',
      state: 'on',
      payload: { containerId: deck },
    });
}

// 安卓只保存进入留存前的队列，没有当时的操作快照。单独保存恢复依据，不生成可撤销的历史事件。
function importHold(db: Repository, id: string, card: Row) {
  const source = card.retentionSource;
  const cloze = card.kind === 'cloze';
  const converted = source === 'convertedReview' && !cloze && Object.keys(object(card.state)).length > 0;
  const paused = cloze && (number(card.stage) > 0 || (card.readingOrigin != null && object(card.readingOrigin).paused === true));
  check(
    converted ||
      (source === 'todo' && !paused) ||
      (source === 'pausedTodo' && paused) ||
      (source === 'completed' && !cloze) ||
      ((source === 'review' || source === 'disabled') && cloze),
  );
  const status = converted ? 'review' : source === 'pausedTodo' ? 'todo' : source;
  db.setSetting('importedHold:' + id, { status, event: randomUUID() });
  check(db.reading.holdEvidence(id, true).status === status);
}

export function androidHistory(db: Repository, root: Row, grades: Iterable<unknown>, cards: Map<string, Row>) {
  const pending = new Map<string, Row>();
  for (const log of rows(root.logs ?? [])) {
    const id = key(log.eventId);
    check(!pending.has(id));
    pending.set(id, log);
  }
  const write = reviewLogWriter(db, { selectedIds: JSON.stringify([...cards.keys()]) });
  const used = new Set<string>();
  const latest = new Map<string, { state: Row; algorithm: string }>();
  const ankiCounts = new Map<string, number>();
  const priorMatches = new Map<string, number>();
  const undoMatches = new Map<string, number>();
  for (const rawGrade of grades) {
    const grade = object(rawGrade);
    const event = key(grade.id);
    const id = key(grade.nodeId);
    const card = cards.get(id);
    const log = pending.get(event);
    const at = number(grade.reviewedAt);
    const algorithm = grade.algorithmVersion === 'anki:historical' ? grade.algorithmVersion : reviewAlgorithm(grade.algorithmVersion);
    const undone = optional(grade.undoneAt);
    check(card && grade.kind === 'fsrs');
    check(
      log &&
        log.nodeId === id &&
        log.rating === grade.rating &&
        log.reviewedAt === at &&
        optional(log.undoneAt) === undone,
    );
    check(undone === null || undone >= at);
    const details = object(JSON.parse(text(grade.details)));
    if (algorithm === 'anki:historical') {
      check(/^anki:[a-f0-9]{64}$/.test(event) && grade.beforeState === 'null' && grade.afterState === 'null');
      const anki = object(Reflect.get(details, 'anki'));
      check(anki.id === at && Reflect.get(anki, 'ease') === grade.rating);
      if (undone === null) ankiCounts.set(id, (ankiCounts.get(id) ?? 0) + 1);
    } else {
      check(card.kind === 'cloze' || Object.keys(object(card.state)).length > 0);
      const next = object(JSON.parse(text(grade.afterState)));
      reviewState(next, id);
      check(stamp(next.lastReviewAt) === at);
      const before = object(JSON.parse(text(grade.beforeState)));
      if (Object.keys(before).length) reviewState(before, id);
      if (details.revlog != null) {
        const review = object(details.revlog);
        check(review.cardId === id && review.rating === grade.rating);
      }
      if (undone === null) {
        if (isDeepStrictEqual(next, card.state)) priorMatches.set(id, at);
        const prior = latest.get(id);
        if (!prior || stamp(prior.state.lastReviewAt) < at) latest.set(id, { state: next, algorithm });
      } else if (isDeepStrictEqual(before, card.state)) {
        undoMatches.set(id, Math.max(undoMatches.get(id) ?? 0, at));
      }
    }
    check(write({
      event_id: event, node_id: id, reviewed_at: at, rating: number(grade.rating, 1, 4),
      algorithm_version: algorithm, before_state: text(grade.beforeState), after_state: text(grade.afterState),
      details: text(grade.details), undone_at: undone,
    }) === 1);
    pending.delete(event);
    used.add(event);
  }
  check(!pending.size);
  for (const [id, { state, algorithm }] of latest) {
    const card = cards.get(id);
    check(card);
    const raw = object(card.state);
    const same = isDeepStrictEqual(state, raw);
    const reset = !same && card.kind === 'cloze' && isResetClozeState(card, raw);
    const dueOverride = !same && !reset && card.kind === 'cloze' && isDueOverrideState(state, raw, number(card.stage));
    // 旧版撤销可回到更早的已知状态。必须同时匹配此前有效评价和其后撤销的前态。
    const olderState = card.kind === 'cloze' && priorMatches.has(id) &&
      priorMatches.get(id)! < stamp(state.lastReviewAt) && (undoMatches.get(id) ?? 0) > stamp(state.lastReviewAt);
    check(same || reset || dueOverride || olderState);
    // 旧快照没有卡片级模型，使用最后一条有效评价。撤销记录不能覆盖当前模型。
    if (card.algorithmVersion === undefined)
      db.query('UPDATE review_cards SET algorithm_version=? WHERE node_id=?').run(algorithm, id);
    else if (!reset) check(card.algorithmVersion === algorithm);
  }
  const add =
    db.query(`INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at)
 VALUES(?,?,?,?,?,?,?)`);
  const lastRead = new Map<string, number>();

  for (const log of rows(root.readingLogs ?? [])) {
    const id = key(log.nodeId);
    const event = key(log.eventId);
    const at = number(log.reviewedAt);
    const action = text(log.action);
    const undone = optional(log.undoneAt);
    check(
      cards.has(id) &&
        !used.has(event) &&
        ['read', 'later', 'dismiss'].includes(action) &&
        (undone === null || undone >= at),
    );
    let before = '{}';
    let after = JSON.stringify({ todo: log.todo, source: log.source });
    if (log.beforeState != null || log.afterState != null) {
      before = text(log.beforeState);
      after = text(log.afterState);
      const previous = object(JSON.parse(before));
      const next = object(JSON.parse(after));
      check(Reflect.get(previous, 'node_id') === id && Reflect.get(next, 'node_id') === id);
      check(Reflect.get(next, 'last_read_at') === at && log.todo == null && !cards.get(id)?.readingExcerpt);
      if (undone === null && cards.get(id)?.readingLastAt === at) {
        check(!lastRead.has(id));
        lastRead.set(id, number(next.reps));
      }
    } else if (action !== 'dismiss') {
      const todo = object(log.todo);
      const result = object(todo.result);
      check(
        todo.version === 1 &&
          result.at === at &&
          result.action === action &&
          validOrigin(object(todo.origin) as TodoOrigin),
      );
      for (const cycle of [result, ...(todo.baseline === null ? [] : [object(todo.baseline)])]) {
        check(cycle.action === 'read' || cycle.action === 'later');
        number(cycle.at);
        number(cycle.due);
        number(cycle.count, 1);
        number(cycle.priority, 0, 10);
        number(cycle.anchor);
        check(typeof cycle.progress === 'number' && cycle.progress >= 0 && cycle.progress <= 1);
        check(
          Array.isArray(cycle.days) && cycle.days.length === 11 && cycle.days.every(v => Number.isFinite(v) && v > 0),
        );
      }
      if (undone === null && cards.get(id)?.readingLastAt === at) {
        check(!lastRead.has(id));
        lastRead.set(id, number(result.count));
      }
    }
    used.add(event);
    if (object(cards.get(id)).readingExcerpt === undefined)
      add.run(event, id, at, action, before, after, undone);
  }
  restoreExcerptHistory(db, cards, rows(root.readingLogs ?? []));
  for (const [id, card] of cards) {
    if (card.kind !== 'cloze' && card.state != null) {
      const state = object(card.state);
      if (Object.keys(state).length) check(number(state.reps) > 0 && (latest.has(id) || ankiCounts.get(id) === state.reps));
    }
    if (card.retentionSource != null) importHold(db, id, card);
    const todo = card.readingEnabled || card.retentionSource === 'todo' || card.retentionSource === 'pausedTodo';
    if (number(card.readingReps ?? 0) > 0 && todo) check(lastRead.get(id) === card.readingReps);
  }
  db.setSetting('studySeededV3', true);
}
