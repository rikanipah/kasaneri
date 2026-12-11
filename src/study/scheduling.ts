/** 计算间隔抖动与负载均衡，管理到期负载缓存。 */
import { constrainedFuzzBounds, stableRandom } from './fuzz';
import { dayStartMs, offsetStudyDayStart, studyDayInterval } from '../core/study-day';
import type { StudySettings } from '../core/settings';
import type { Repository } from '../data/database';
import type { Material } from '../core/model';

type Row = Record<string, unknown>;
export type LoadBalanceCache = { dayStart: number; counts: Map<string, Map<number, number>> };

export class Scheduling {
  private cache: LoadBalanceCache | null = null;
  constructor(
    private readonly repository: Repository,

    private readonly settings: () => StudySettings,
    private readonly presetKeyFor: (folderId: string | null) => string,
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  counts(now: number): LoadBalanceCache {
    const hour = this.settings().dayStartHour;
    const dayStart = dayStartMs(now, hour);
    if (this.cache?.dayStart === dayStart) return this.cache;
    const counts = new Map<string, Map<number, number>>();
    const rows = this.repository
      .query(`SELECT r.review_deck_id AS deckId,r.due_at AS dueAt,count(*) AS count
      FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND r.stage=2 AND r.due_at>=? AND r.due_at<?
      GROUP BY r.review_deck_id,r.due_at`)
      .all(dayStart, offsetStudyDayStart(now, hour, 100)) as Row[];
    for (const row of rows) {
      const key = this.presetKeyFor(String(row.deckId));
      const day = studyDayInterval(dayStart, Number(row.dueAt), hour);
      let bucket = counts.get(key);
      if (!bucket) counts.set(key, (bucket = new Map()));
      bucket.set(day, (bucket.get(day) || 0) + Number(row.count));
    }
    this.cache = { dayStart, counts };
    return this.cache;
  }

  adjust(presetKey: string, stage: unknown, enabled: unknown, dueAt: unknown, delta: number): void {
    const cache = this.cache;
    if (!cache) return;
    if (Number(stage) !== 2 || !Number(enabled)) return;
    const at = Number(dueAt);
    if (!Number.isFinite(at)) return;
    const day = studyDayInterval(cache.dayStart, at, this.settings().dayStartHour);
    if (day < 0 || day >= 100) return;
    let bucket = cache.counts.get(presetKey);
    if (!bucket) cache.counts.set(presetKey, (bucket = new Map()));
    const next = (bucket.get(day) || 0) + delta;
    if (next > 0) bucket.set(day, next);
    else bucket.delete(day);
  }

  reviewIntervalDays(
    node: Material,
    reviewDeckId: string,
    raw: number,
    minimum: number,
    maximum: number,
    now: number,
    reps: number,
  ): number {
    const ideal = Math.min(maximum, Math.max(minimum, Math.round(raw)));
    const [lower, upper] = constrainedFuzzBounds(raw, minimum, maximum);
    const balanced = this.balancedInterval(node.id, reviewDeckId, lower, upper, now, reps, ideal);
    if (balanced !== null) return balanced;
    if (this.settings().reviewFuzz === false) return ideal;
    const factor = stableRandom(String(node.id) + '|' + String(reps));
    return lower + Math.floor(factor * (1 + upper - lower));
  }

  private balancedInterval(
    nodeId: string,
    reviewDeckId: string,
    lower: number,
    upper: number,
    now: number,
    reps: number,
    ideal: number,
  ): number | null {
    if (this.settings().loadBalance !== true) return null;
    if (ideal > 90 || lower > 90) return null;
    if (upper <= lower) return null;
    const { dayStart, counts } = this.counts(now);
    const hour = this.settings().dayStartHour;
    const perDay = counts.get(this.presetKeyFor(reviewDeckId));
    const easyDays = this.settings().easyDays;
    const relatedOffsets = this.relatedDueOffsets(nodeId, dayStart, hour, lower - 5, upper + 5);
    const candidates: { offset: number; weight: number }[] = [];
    let total = 0;
    for (let offset = lower; offset <= upper; offset++) {
      const due = perDay?.get(offset) || 0;
      let weight = due === 0 ? 1 : Math.pow(1 / due, 2.15) * Math.pow(1 / Math.max(1, offset), 3);
      if (Array.isArray(easyDays) && easyDays.length === 7) {
        const weekday = (new Date(offsetStudyDayStart(now, hour, offset)).getDay() + 6) % 7;
        const mult = Number(easyDays[weekday]);
        if (Number.isFinite(mult) && mult > 0) weight *= mult;
      }
      if (relatedOffsets.length > 0) {
        let minDiff = Infinity;
        for (const relDay of relatedOffsets) {
          const diff = Math.abs(offset - relDay);
          if (diff < minDiff) minDiff = diff;
        }
        if (minDiff === 0) weight *= 0.15;
        else if (minDiff <= 5) weight *= 0.45;
      }
      candidates.push({ offset, weight });
      total += weight;
    }
    if (total <= 0) return ideal;
    let pick = stableRandom(String(nodeId) + '|' + String(reps) + '|' + String(ideal)) * total;
    for (const candidate of candidates) {
      pick -= candidate.weight;
      if (pick <= 0) return candidate.offset;
    }
    return candidates[candidates.length - 1]!.offset;
  }

  private relatedDueOffsets(
    nodeId: string,
    dayStart: number,
    hour: number,
    minOffset: number,
    maxOffset: number,
  ): number[] {
    const startMs = dayStart + Math.max(0, minOffset) * 86400000;
    const endMs = dayStart + (maxOffset + 1) * 86400000;
    const rows = this.repository
      .query(
        `SELECT r.due_at AS dueAt
         FROM review_cards r
         WHERE r.enabled=1 AND r.eligible=1 AND r.stage=2 AND r.due_at>=? AND r.due_at<?
           AND r.node_id IN (
             SELECT child_id FROM card_relations WHERE parent_id=?
             UNION
             SELECT parent_id FROM card_relations WHERE child_id=?
           )`,
      )
      .all(startMs, endMs, nodeId, nodeId) as Array<{ dueAt: number }>;
    return rows.map(row => studyDayInterval(dayStart, Number(row.dueAt), hour));
  }
}
