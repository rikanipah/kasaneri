/** 以当前模型计算固定复习日的示例，和真实评价、排程完全隔离。 */
import type { CardCurvePoint } from '../../core/model';
import type { FsrsScheduler } from '../deck-scheduler';

export function simulateReviews(model: FsrsScheduler['model']): CardCurvePoint[] {
  const days = [0, 1, 3, 8, 17, 20, 21, 26, 32, 68];
  const result: CardCurvePoint[] = [];
  let memory = { stability: 0, difficulty: 0, stabilityFast: 0 };
  for (let i = 0; i < days.length - 1; i++) {
    const elapsedDays = i ? days[i] - days[i - 1] : 0;
    const retrievability = i ? model.forgettingCurve(memory, elapsedDays) : 1;
    const rating = i === 4 ? 1 : i === 5 || i === 0 ? 2 : 3;
    const next = model.step({ memoryState: memory, elapsedDays, retrievability, rating });
    memory = { ...memory, ...next };
    const probabilities = sampleDecay((days[i + 1] - days[i]) * 86400000, days[days.length - 1] * 86400000, d =>
      model.forgettingCurve(memory, d),
    );
    if (!probabilities.length) return [];
    result.unshift({
      id: String(i),
      at: days[i] * 86400000,
      until: days[i + 1] * 86400000,
      rating,
      source: 'replay',
      probabilities,
      stability: memory.stability,
      difficulty: memory.difficulty,
    });
  }
  return result;
}

/** Use elapsed time for display only. Review state updates keep the scheduler's study-day rules. */
export function sampleDecay(spanMs: number, windowMs: number, recall: (days: number) => number): number[] {
  const days = spanMs / 86400000;
  const points = Math.max(6, Math.min(1024, Math.ceil(Math.max(days, (1000 * spanMs) / Math.max(windowMs, 1)))));
  const result: number[] = [];
  for (let n = 0; n <= points; n++) {
    const p = recall((days * n) / points);
    if (!Number.isFinite(p)) return [];
    result.push(Math.max(0, Math.min(1, p)));
  }
  return result;
}

/** Keep the single-card chart focused on history, independent of the long-range forecast selector. */
export function previewDecay(interval: number, elapsed: number, recall: (days: number) => number) {
  if (!Number.isFinite(interval) || interval <= 0 || !Number.isFinite(elapsed) || elapsed < 0) return [];
  const horizon = Math.min(3650, Math.max(interval / 2, 1.5 * interval - elapsed));
  const data = [];
  for (let i = 0; i <= 256; i++) {
    const days = horizon * (i / 256) ** 2;
    const probability = recall(elapsed + days);
    if (!Number.isFinite(probability)) return [];
    data.push({ days, probability: Math.max(0, Math.min(1, probability)) });
  }
  return data;
}
