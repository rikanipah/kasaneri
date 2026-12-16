/** 仅在同一轮父子重学中，已完成部分短期的子卡可暂时豁免间隔门槛。 */
import { hasHoldTag, type RawReviewCardRow } from '../store';
import type { ReviewSessionEnv, ReviewSessionState } from './types';

type Member = Pick<RawReviewCardRow, 'state' | 'due_at' | 'review_deck_id' | 'stage'> & { returnState?: string };
export interface WholeShortTerm {
  parent: string;
  members: ReadonlyMap<string, Member>;
}

export function afterShortGrade(
  env: ReviewSessionEnv,
  prior: WholeShortTerm | undefined,
  id: string,
  children: string[],
): WholeShortTerm | undefined {
  if (!prior && !children.length) return;
  if (prior && !prior.members.has(id)) return;
  const parent = prior?.parent ?? id;
  const members = new Map(prior?.members);
  for (const key of [id, ...children]) {
    const row = env.store.getRawReviewCardRow(key);
    // 任意成员触发 leech 暂停立即中止，已写入的重学进度保留。
    if (!row?.enabled || ![1, 2, 3].includes(row.stage)) return;
    const previous = prior?.members.get(key);
    const returnState = previous?.stage === 2 ? previous.state : previous?.returnState;
    members.set(key, row.stage !== 2 && returnState ? { ...row, returnState } : row);
  }
  if (members.get(parent)?.stage === 2) return;
  return { parent, members };
}

export function shortTarget(env: ReviewSessionEnv, session: ReviewSessionState) {
  const cycle = session.wholeShortTerm;
  if (!cycle) return;
  const { parent, members } = cycle;
  const cancel = () => {
    session.wholeShortTerm = undefined;
  };
  const prerequisites = new Set(env.cacheHub.rawPrerequisites(parent));
  const blocked = env.cacheHub.blockedIds();
  for (const child of prerequisites) {
    if (!members.has(child) && (blocked.has(child) || !env.cacheHub.dependencies.mastered(child))) return cancel();
  }
  let partial: { id: string; row: RawReviewCardRow } | undefined;
  let whole: typeof partial;
  for (const [id, saved] of members) {
    const row = env.store.getRawReviewCardRow(id);
    if (
      !row?.enabled ||
      !row.eligible ||
      hasHoldTag(env.store.repository, id) ||
      Number(row.buried_until) > env.now() ||
      row.state !== saved.state ||
      row.due_at !== saved.due_at ||
      row.stage !== saved.stage ||
      row.review_deck_id !== saved.review_deck_id
    )
      return cancel();
    if (id === parent) whole = { id, row };
    else {
      if (!prerequisites.has(id) || blocked.has(id)) return cancel();
      if (row.stage !== 2 && (!partial || row.due_at < partial.row.due_at)) partial = { id, row };
    }
  }
  return partial ?? whole;
}

export function rememberShortGrade(session: ReviewSessionState, eventId: string, next?: WholeShortTerm) {
  if (!session.wholeShortTerm && !next) return;
  (session.shortUndo ??= new Map()).set(eventId, session.wholeShortTerm);
  session.wholeShortTerm = next;
}
