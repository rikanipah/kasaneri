import { constrainedFuzzBounds, stableRandom } from './fuzz';
import { dayStartMs } from './quota';
import type { StudySettings } from '../core/settings';
import type { Repository } from '../data/database';
import type { Material } from '../core/model';

type Row = Record<string, any>;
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
    if (this.cache) return this.cache;
    const dayStart = dayStartMs(now, this.settings().dayStartHour);
    const counts = new Map<string, Map<number, number>>();
    const rows = this.repository.query(`SELECT n.folder_id AS folderId,CAST((r.due_at-?)/86400000 AS INTEGER) AS day,count(*) AS count
      FROM review_cards r JOIN nodes n ON n.id=r.node_id
      WHERE r.stage=2 AND r.enabled=1 AND n.deleted_at IS NULL AND r.due_at>=? AND r.due_at<?
      GROUP BY n.folder_id,day`).all(dayStart, dayStart, dayStart + 100 * 86400000) as Row[];
    for (const row of rows) {
      const key = this.presetKeyFor(row.folderId ? String(row.folderId) : null);
      const day = Number(row.day);
      let bucket = counts.get(key);
      if (!bucket) counts.set(key, bucket = new Map());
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
    const day = Math.floor((at - cache.dayStart) / 86400000);
    if (day < 0 || day >= 100) return;
    let bucket = cache.counts.get(presetKey);
    if (!bucket) cache.counts.set(presetKey, bucket = new Map());
    const next = (bucket.get(day) || 0) + delta;
    if (next > 0) bucket.set(day, next);
    else bucket.delete(day);
  }

  reviewIntervalDays(node: Material, dueAt: number, raw: number, minimum: number, maximum: number, now: number, reps: number): number {
    const ideal = Math.min(maximum, Math.max(minimum, Math.round(raw)));
    const [lower, upper] = constrainedFuzzBounds(raw, minimum, maximum);
    const balanced = this.balancedInterval(node, dueAt, lower, upper, now, reps, ideal);
    if (balanced !== null) return balanced;
    if (this.settings().reviewFuzz === false) return ideal;
    const factor = stableRandom(String(node.id) + '|' + String(reps));
    return lower + Math.floor(factor * (1 + upper - lower));
  }

  private balancedInterval(node: Material, dueAt: number, lower: number, upper: number, now: number, reps: number, ideal: number): number | null {
    if (this.settings().loadBalance !== true) return null;
    if (ideal > 90 || lower > 90) return null;
    if (upper <= lower) return null;
    const { dayStart, counts } = this.counts(now);
    const perDay = counts.get(this.presetKeyFor(node.folderId));
    const baseDay = Math.floor((dueAt - dayStart) / 86400000);
    const candidates: { offset: number; weight: number }[] = [];
    let total = 0;
    for (let offset = lower; offset <= upper; offset++) {
      const due = perDay?.get(baseDay + offset - ideal) || 0;
      const weight = due === 0 ? 1 : Math.pow(1 / due, 2.15) * Math.pow(1 / Math.max(1, offset), 3);
      candidates.push({ offset, weight });
      total += weight;
    }
    let pick = stableRandom(String(node.id) + '|' + String(reps) + '|' + String(baseDay)) * total;
    for (const candidate of candidates) {
      pick -= candidate.weight;
      if (pick <= 0) return candidate.offset;
    }
    return candidates[candidates.length - 1]!.offset;
  }
}
