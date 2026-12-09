/** 收集候选卡，应用额度、分组、排序与队列混排。 */
import { t } from '../core/i18n';
import { assembleFsrsPushQueue, assembleReadingPushQueue } from '../vendor/foliole/unifiedPushQueueAssembler';
import { resolveInheritedPushQueuePriority } from '../vendor/foliole/unifiedPushQueueRules';
import { isReviewDeckId } from '../core/model';
import {
  scheduledIntervalDays,
  dailySlots,
  quotaChain,
  hasDailyQuota,
  type QuotaContext,
  type DailySlots,
} from './quota';

type Row = Record<string, unknown>;

export interface QueueContext extends QuotaContext {
  blockedJson(): string;

  card(row: Row): any;

  deckScheduler(folderId: string): {
    chrono: { difference(a: Date, b: Date): number };
    model: { forgettingCurve(card: any, elapsed: number): number };
  };
}

export const inDeckOn = (col: string) => `${col} IN(WITH RECURSIVE decks(id) AS(
  SELECT id FROM nodes WHERE id=? AND kind='folder' AND deleted_at IS NULL
  UNION ALL SELECT c.id FROM nodes c JOIN decks p ON c.parent_id=p.id WHERE c.kind='folder' AND c.deleted_at IS NULL
) SELECT id FROM decks)`;
export const inDeck = inDeckOn('n.folder_id');
export const unlocked = 'n.id NOT IN(SELECT value FROM json_each(?))';

export function unlockedFilter(
  blockedJson: string,
  idColumn = 'n.id',
): { cte: string; clause: string; args: string[] } {
  if (blockedJson === '[]') return { cte: '', clause: '1=1', args: [] };
  return {
    cte: 'WITH blocked_ids(id) AS (SELECT value FROM json_each(?)) ',
    clause: `NOT EXISTS(SELECT 1 FROM blocked_ids b WHERE b.id=${idColumn})`,
    args: [blockedJson],
  };
}

export const readingEligible =
  "n.kind<>'folder' AND n.deleted_at IS NULL AND n.push_ready=1 AND s.enabled=1 AND (n.kind<>'cloze' OR r.enabled=0)";
export const readingReleaseAt = 'MAX(s.due_at,COALESCE(s.buried_until,0))';
export const readingDue = readingEligible + ' AND s.due_at<=? AND COALESCE(s.buried_until,0)<=?';
export const deckScope = (folderId: string | null) =>
  folderId ? { filter: `AND ${inDeck}`, args: [folderId] } : { filter: '', args: [] };
export const deckScopeOn = (col: string, folderId: string | null) =>
  folderId ? { filter: `AND ${inDeckOn(col)}`, args: [folderId] } : { filter: '', args: [] };
export const cardStudyScope = (folderId: string | null) =>
  !folderId || isReviewDeckId(folderId) ? reviewDeckScope(folderId) : deckScopeOn('r.folder_id', folderId);

export const inReviewDeck = `r.review_deck_id IN(WITH RECURSIVE decks(id) AS(
  SELECT id FROM review_decks WHERE id=? AND deleted_at IS NULL
  UNION ALL SELECT c.id FROM review_decks c JOIN decks p ON c.parent_id=p.id WHERE c.deleted_at IS NULL
) SELECT id FROM decks)`;
export const reviewDeckScope = (deckId: string | null) =>
  deckId ? { filter: `AND ${inReviewDeck}`, args: [deckId] } : { filter: '', args: [] };

export function studyScope(mode: 'cards' | 'reading', folderId: string | null) {
  return mode === 'cards' && (!folderId || isReviewDeckId(folderId)) ? reviewDeckScope(folderId) : deckScope(folderId);
}

export function reviewQueueCounts(context: QuotaContext, blocked: string, learnAheadMs: number) {
  const now = context.now(),
    folderId = context.active().folderId;
  const scope =
    !folderId || isReviewDeckId(folderId) ? reviewDeckScope(folderId) : deckScopeOn('r.folder_id', folderId);
  const lock = unlockedFilter(blocked, 'r.node_id');
  const horizon = now + learnAheadMs;

  const rows = context.repository
    .query(`${lock.cte}SELECT r.review_deck_id AS id,
    SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
    SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS intradayLearning,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=1 AND r.due_at<=? THEN 1 ELSE 0 END) AS dayLearning
    FROM review_cards r
    WHERE r.enabled=1 AND r.eligible=1 AND r.due_at<=?
      AND COALESCE(r.buried_until,0)<=? AND ${lock.clause} ${scope.filter}
    GROUP BY r.review_deck_id`)
    .all(...lock.args, now, now, horizon, now, horizon, now, ...scope.args);
  const direct = new Map<string, DailySlots>();
  const dayLearningByDeck = new Map<string, number>();
  let intradayLearning = 0;
  for (const row of rows) {
    const id = String(row.id);
    direct.set(id, { new: Number(row.fresh), review: Number(row.review), reading: 0 });
    intradayLearning += Number(row.intradayLearning);
    const dl = Number(row.dayLearning);
    if (dl > 0) dayLearningByDeck.set(id, dl);
  }
  return { direct, intradayLearning, dayLearningByDeck };
}

export function interleave<T>(review: T[], fresh: T[]): T[] {
  const result: T[] = [];
  if (!fresh.length) return [...review];
  if (!review.length) return [...fresh];
  const ratio = (review.length + 1) / (fresh.length + 1);
  let i = 0,
    j = 0;
  while (i < review.length || j < fresh.length) {
    if (j >= fresh.length) {
      result.push(review[i++]);
      continue;
    }
    if (i >= review.length) {
      result.push(fresh[j++]);
      continue;
    }
    if ((j + 1) * ratio < i + 1) result.push(fresh[j++]);
    else result.push(review[i++]);
  }
  return result;
}

export function buildQueue(context: QueueContext): string[] {
  const { repository, settings, profiles } = context;
  const session = context.active(),
    now = context.now(),
    at = new Date(now),
    blocked = context.blockedJson();
  const slots = dailySlots(context);
  const reads: Row[] = [];
  if (session.mode !== 'cards') {
    const hasAbsPriority = !!repository
      .query('SELECT 1 FROM nodes WHERE priority=0 AND deleted_at IS NULL LIMIT 1')
      .get();
    if (hasAbsPriority) {
      const scope = deckScope(session.folderId);
      const readingRows = repository
        .query(`WITH RECURSIVE absolute_priority(id) AS (
        SELECT id FROM nodes WHERE priority=0 AND deleted_at IS NULL
        UNION ALL
        SELECT child.id FROM nodes child JOIN absolute_priority parent ON parent.id=child.parent_id
        WHERE child.priority IS NULL AND child.deleted_at IS NULL
      )
        SELECT n.id,n.parent_id,n.folder_id,n.priority,s.due_at,s.interval_ms FROM reading_state s JOIN nodes n ON n.id=s.node_id
        LEFT JOIN review_cards r ON r.node_id=n.id
        WHERE ${readingDue} ${scope.filter}
        ORDER BY n.id IN(SELECT id FROM absolute_priority) DESC,s.due_at,n.position,n.id`)
        .iterate(now, now, ...scope.args);
      for (const row of readingRows) {
        if (!hasDailyQuota(context, String(row.folder_id), 1, slots)) continue;
        reads.push(row);
        if (reads.length === 500) break;
      }
    } else {
      const scope = deckScopeOn('s.folder_id', session.folderId);
      const readingRows = repository
        .query(`SELECT s.node_id AS id,s.folder_id,s.due_at,s.interval_ms
        FROM reading_state s
        WHERE s.enabled=1 AND s.eligible=1 AND s.due_at<=? AND COALESCE(s.buried_until,0)<=? ${scope.filter}
        ORDER BY s.due_at,s.node_id`)
        .iterate(now, now, ...scope.args);
      for (const row of readingRows) {
        if (!hasDailyQuota(context, String(row.folder_id), 1, slots)) continue;
        reads.push({ ...row });
        if (reads.length === 500) break;
      }
      if (reads.length) {
        const idsJson = JSON.stringify(reads.map(r => String(r.id)));
        const nodeInfo = new Map<string, Row>(
          (
            repository
              .query('SELECT id,parent_id,priority,position FROM nodes WHERE id IN(SELECT value FROM json_each(?))')
              .all(idsJson) as Row[]
          ).map(r => [String(r.id), r]),
        );
        for (const row of reads) {
          const info = nodeInfo.get(String(row.id));
          if (info) {
            row.parent_id = info.parent_id;
            row.priority = info.priority;
            row.position = info.position;
          }
        }
        reads.sort(
          (a, b) =>
            Number(a.due_at) - Number(b.due_at) ||
            Number(a.position || 0) - Number(b.position || 0) ||
            (String(a.id) < String(b.id) ? -1 : 1),
        );
      }
    }
  }
  const limited: Row[] = [];
  if (session.mode === 'cards') {
    const lock = unlockedFilter(blocked, 'r.node_id');
    const cardScope =
      !session.folderId || isReviewDeckId(session.folderId)
        ? reviewDeckScope(session.folderId)
        : deckScopeOn('r.folder_id', session.folderId);
    const cardSql = (
      stagePred: string,
    ) => `${lock.cte}SELECT r.node_id AS id,r.review_deck_id,r.stage,r.day_learning,r.due_at,r.scheduled_days,r.difficulty,r.last_review_at
      FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND ${stagePred} AND r.due_at<=? AND COALESCE(r.buried_until,0)<=?
        AND ${lock.clause} ${cardScope.filter}
      ORDER BY r.due_at,r.node_id`;
    const stageStreams = ['r.stage IN(1,3)', 'r.stage=2', 'r.stage=0'];
    outer: for (const stagePred of stageStreams) {
      const iter = repository
        .query(cardSql(stagePred))
        .iterate(...lock.args, now, now, ...cardScope.args) as Iterable<Row>;
      for (const row of iter) {
        if (row.stage === 0 || row.stage === 2 || Number(row.day_learning) === 1) {
          const kind = row.stage === 0 ? 'new' : 'review';
          const chain = quotaChain(context, String(row.review_deck_id), slots);
          if (chain.some(remaining => remaining[kind] <= 0)) continue;
          for (const remaining of chain) {
            remaining[kind]--;
            if (kind === 'review' && !settings.newCardsIgnoreReviewLimit) {
              remaining.new = Math.min(remaining.new, remaining.review);
            }
          }
        }
        limited.push({ ...row });
        if (limited.length === 500) break outer;
      }
    }
    if (limited.length) {
      const idsJson = JSON.stringify(limited.map(r => String(r.id)));
      const detailMap = new Map<string, Row>(
        (
          repository
            .query(`SELECT n.id,n.created_at,r.state,r.algorithm_version
          FROM nodes n JOIN review_cards r ON r.node_id=n.id
          WHERE n.id IN(SELECT value FROM json_each(?))`)
            .all(idsJson) as Row[]
        ).map(r => [String(r.id), r]),
      );
      for (const row of limited) {
        const detail = detailMap.get(String(row.id));
        if (detail) {
          row.created_at = detail.created_at;
          row.state = detail.state;
          row.algorithm_version = detail.algorithm_version;
          if (typeof detail.state === 'string') {
            try {
              const parsed = JSON.parse(detail.state);
              row.final_interval_days = parsed?.finalIntervalDays ?? null;
              row.state_due_at = parsed?.dueAt ?? null;
            } catch {}
          }
        }
      }
    }
  }
  const metadata = new Map<string, Row>(reads.map(row => [String(row.id), row]));

  const missingParents = [
    ...new Set(
      reads
        .map(row => (row.parent_id ? String(row.parent_id) : null))
        .filter((id): id is string => !!id && !metadata.has(id)),
    ),
  ];
  if (missingParents.length) {
    const ancestors = repository
      .query(`WITH RECURSIVE anc(id,parent_id,priority) AS (
      SELECT id,parent_id,priority FROM nodes WHERE id IN(SELECT value FROM json_each(?)) AND deleted_at IS NULL
      UNION
      SELECT p.id,p.parent_id,p.priority FROM nodes p JOIN anc c ON p.id=c.parent_id WHERE p.deleted_at IS NULL
    ) SELECT id,parent_id,priority FROM anc`)
      .all(JSON.stringify(missingParents)) as Row[];
    for (const row of ancestors) if (!metadata.has(String(row.id))) metadata.set(String(row.id), row);
  }
  const pathFrom = (id: string) => {
    const chain: Row[] = [],
      seen = new Set<string>();
    let current: string | null = id;
    while (current) {
      if (seen.has(current)) throw Error(t('目录包含循环关系。'));
      seen.add(current);
      let node = metadata.get(current);
      if (!node) {
        node = repository
          .query('SELECT id,parent_id,priority FROM nodes WHERE id=? AND deleted_at IS NULL')
          .get(current) as Row | undefined;
        if (node) metadata.set(current, node);
      }
      if (!node) break;
      chain.push(node);
      current = node.parent_id ? String(node.parent_id) : null;
    }
    return chain;
  };
  if (session.mode === 'reading') {
    const reading = reads.map(row => {
      const id = String(row.id),
        path = pathFrom(id),
        dueAt = new Date(Number(row.due_at)).toISOString();
      const priority = resolveInheritedPushQueuePriority(
        path.map(node => node.priority),
        settings.defaultPriority as any,
      );
      return {
        id,
        priority,
        pathNodeIds: path.reverse().map(node => String(node.id)),
        nextAt: dueAt,
        dueAt,
        intervalDurationMs: Number(row.interval_ms),
      };
    });
    return assembleReadingPushQueue(reading, {
      priorityRatio: settings.priorityRatio,
      materialDispersion:
        settings.directoryDispersion === false
          ? undefined
          : { now: at.toISOString(), readingInitialIntervalMs: settings.readingInitialDays * 86400000 },
    }).map(row => row.id);
  }
  const retrievabilityOf = new Map<string, number>();
  const lastReviewOf = new Map<string, number>();
  const ordered = assembleFsrsPushQueue(
    limited.map(row => {
      const id = String(row.id),
        deckId = String(row.review_deck_id);
      const pathNodeIds: string[] = [];
      for (let current: string | null = deckId; current; current = profiles.folders.get(current)?.parentId ?? null)
        pathNodeIds.unshift(current);
      pathNodeIds.push(id);
      if (row.stage === 0) return { id, pathNodeIds, priority: 5 as const, retrievability: 1 };
      if (row.stage === 1 || row.stage === 3) return { id, pathNodeIds, priority: 5 as const, retrievability: -1 };
      const scheduler = context.deckScheduler(deckId),
        card = context.card(row);
      if (card.lastReviewAt) lastReviewOf.set(id, card.lastReviewAt.getTime());
      const elapsed = card.lastReviewAt ? scheduler.chrono.difference(card.lastReviewAt, at) : 0;
      const retrievability = scheduler.model.forgettingCurve(card, elapsed);
      retrievabilityOf.set(id, retrievability);
      return { id, pathNodeIds, priority: 5 as const, retrievability };
    }),
    { priorityRatio: 1, materialDispersion: settings.directoryDispersion === false ? undefined : {} },
  ).map(row => row.id);

  const stages = new Map(limited.map(row => [String(row.id), Number(row.stage)]));
  const dueAt = new Map(limited.map(row => [String(row.id), Number(row.due_at)]));
  const groups: { learning: string[]; review: string[]; fresh: string[] } = { learning: [], review: [], fresh: [] };

  const dayLearning = new Map(limited.map(row => [String(row.id), Number(row.day_learning || 0)]));
  const interdayIds: string[] = [];
  for (const id of ordered) {
    const stage = stages.get(id);
    const interday = (stage === 1 || stage === 3) && dayLearning.get(id) === 1;
    if (interday) interdayIds.push(id);
    (stage === 0 ? groups.fresh : stage === 2 || interday ? groups.review : groups.learning).push(id);
  }

  const folders = new Map(limited.map(row => [String(row.id), String(row.review_deck_id ?? '')]));
  const dayIndex = Math.floor((now - Date.UTC(2020, 0, 1)) / 86400000);
  const stableHash = (value: string) => {
    let hash = 2166136261 ^ dayIndex;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash;
  };
  const folderPath = (folderId: string) => {
    const parts: string[] = [];
    let cursor: string | null | undefined = folderId;
    for (let guard = 0; cursor && guard < 32; guard++) {
      const folder = profiles.folders.get(cursor);
      if (!folder) break;
      parts.unshift(folder.title);
      cursor = folder.parentId;
    }
    return parts.join('/');
  };
  const pathOf = (id: string) => folderPath(folders.get(id) || '');
  const createdAt = new Map(
    limited.map(row => {
      const raw = row.created_at;
      const ms = typeof raw === 'number' ? raw : typeof raw === 'string' && raw ? Date.parse(raw) : 0;
      return [String(row.id), Number.isFinite(ms) ? ms : 0];
    }),
  );

  const gather = settings.newCardGatherOrder || 'position';
  if (gather === 'deck' || gather === 'deckThenRandom') {
    const base = (a: string, b: string) => pathOf(a).localeCompare(pathOf(b));
    groups.fresh.sort(
      gather === 'deck'
        ? (a, b) => base(a, b) || (a < b ? -1 : 1)
        : (a, b) => base(a, b) || stableHash(a) - stableHash(b),
    );
  } else if (gather === 'lowest')
    groups.fresh.sort((a, b) => (Number(createdAt.get(a)) || 0) - (Number(createdAt.get(b)) || 0) || (a < b ? -1 : 1));
  else if (gather === 'highest')
    groups.fresh.sort((a, b) => -(Number(createdAt.get(a)) || 0) + (Number(createdAt.get(b)) || 0) || (a < b ? -1 : 1));
  else if (gather === 'random' || settings.newOrder === 'random')
    groups.fresh.sort((a, b) => stableHash(a) - stableHash(b));

  const intervalDays = new Map(
    limited.map(row => {
      const lastAt =
        row.last_review_at === null || row.last_review_at === undefined
          ? undefined
          : new Date(Number(row.last_review_at)).toISOString();
      const finalDays =
        row.final_interval_days === null || row.final_interval_days === undefined
          ? undefined
          : Number(row.final_interval_days);
      return [
        String(row.id),
        scheduledIntervalDays(
          {
            finalIntervalDays: finalDays,
            dueAt: row.state_due_at ? String(row.state_due_at) : undefined,
            scheduledDays: Number(row.scheduled_days || 0),
            state: Number(row.stage),
            dayLearning: Number(row.day_learning || 0),
            lastReviewAt: lastAt,
          },
          Number(row.due_at),
          settings.dayStartHour,
        ),
      ];
    }),
  );
  const relativeOverdue = (id: string) => {
    const days = intervalDays.get(id) || 0;
    if (days <= 0) return Number.POSITIVE_INFINITY;
    const last = lastReviewOf.get(id);
    const elapsed =
      last !== undefined ? Math.max(0, (now - last) / 86400000) : (now - (dueAt.get(id) || 0)) / 86400000 + days;
    return elapsed / days;
  };
  const easeOf = new Map(limited.map(row => [String(row.id), Number(row.difficulty ?? 0)]));
  const tie = (a: string, b: string) => stableHash(a) - stableHash(b);
  switch (settings.reviewOrder) {
    case 'relative':
      groups.review.sort((a, b) => relativeOverdue(b) - relativeOverdue(a) || tie(a, b));
      break;
    case 'intervals':
      groups.review.sort((a, b) => (intervalDays.get(a) || 0) - (intervalDays.get(b) || 0) || tie(a, b));
      break;
    case 'intervalsDesc':
      groups.review.sort((a, b) => (intervalDays.get(b) || 0) - (intervalDays.get(a) || 0) || tie(a, b));
      break;
    case 'ease':
      groups.review.sort((a, b) => (easeOf.get(b) || 0) - (easeOf.get(a) || 0) || tie(a, b));
      break;
    case 'easeDesc':
      groups.review.sort((a, b) => (easeOf.get(a) || 0) - (easeOf.get(b) || 0) || tie(a, b));
      break;
    case 'retrievability':
      groups.review.sort((a, b) => (retrievabilityOf.get(a) || 0) - (retrievabilityOf.get(b) || 0) || tie(a, b));
      break;
    case 'retrievabilityDesc':
      groups.review.sort((a, b) => (retrievabilityOf.get(b) || 0) - (retrievabilityOf.get(a) || 0) || tie(a, b));
      break;
    case 'due':
      groups.review.sort((a, b) => (dueAt.get(a) || 0) - (dueAt.get(b) || 0) || tie(a, b));
      break;
    case 'dueThenDeck':
      groups.review.sort(
        (a, b) => (dueAt.get(a) || 0) - (dueAt.get(b) || 0) || pathOf(a).localeCompare(pathOf(b)) || tie(a, b),
      );
      break;
    case 'deckThenDue':
      groups.review.sort(
        (a, b) => pathOf(a).localeCompare(pathOf(b)) || (dueAt.get(a) || 0) - (dueAt.get(b) || 0) || tie(a, b),
      );
      break;
    case 'added':
      groups.review.sort((a, b) => (createdAt.get(a) || 0) - (createdAt.get(b) || 0) || tie(a, b));
      break;
    case 'addedDesc':
      groups.review.sort((a, b) => (createdAt.get(b) || 0) - (createdAt.get(a) || 0) || tie(a, b));
      break;
    case 'random':
      groups.review.sort(tie);
      break;
    default:
      break;
  }
  if (interdayIds.length) {
    const mix = settings.interdayLearningMix || 'mixed';
    const interdaySet = new Set(interdayIds);
    const reviews = groups.review.filter(id => !interdaySet.has(id));
    if (mix === 'before') groups.review = [...interdayIds, ...reviews];
    else if (mix === 'after') groups.review = [...reviews, ...interdayIds];
    else groups.review = interleave(reviews, interdayIds);
  }
  const order = settings.newReviewOrder || 'mixed';
  if (order === 'newFirst') return [...groups.learning, ...groups.fresh, ...groups.review];
  if (order === 'reviewFirst') return [...groups.learning, ...groups.review, ...groups.fresh];
  return [...groups.learning, ...interleave(groups.review, groups.fresh)];
}
