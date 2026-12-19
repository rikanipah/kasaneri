/** 对同一批已转换训练样本用同一种评分方法作只读对比。 */
import { compareFsrs6 } from './fsrs6-comparison';
import type { OptimizeRequest, TrainingSampleComparison } from '../../core/model';
import type { ReviewSettings } from '../../core/settings';
import { DeckSchedulerPool } from '../deck-scheduler';

type FSRSItemsWithCardIds = import('@open-spaced-repetition/binding', { with: {
  'resolution-mode': 'import',
}}).FSRSItemsWithCardIds;
type Binding = Pick<
  typeof import('@open-spaced-repetition/binding', { with: { 'resolution-mode': 'import' }}),
  'FSRSBinding'
>;
type ModelVersion = OptimizeRequest['modelVersion'];
type Score = { logLoss: number; rmseBins: number };

function finiteWeights(version: ModelVersion, weights: number[]): boolean {
  return (
    (version === 'FSRS-6' ? [17, 19, 21].includes(weights.length) : weights.length === 34) &&
    weights.every(Number.isFinite)
  );
}

export async function compareTrainingSamples(
  binding: Binding,
  sample: FSRSItemsWithCardIds,
  version: ModelVersion,
  profile: ReviewSettings | null,
  candidateWeights: number[],
): Promise<TrainingSampleComparison> {
  const context = { method: 'same-training-samples' as const, sampleCount: sample.items.length };
  const unavailable = (
    reason: Extract<TrainingSampleComparison, { status: 'not-compared' }>['reason'],
  ): TrainingSampleComparison => ({ ...context, status: 'not-compared', reason });
  if (!profile) return unavailable('current-profile-unavailable');
  if (profile.fsrsVersion !== version) return unavailable('model-mismatch');
  if (
    (profile.fsrsWeights.length && !finiteWeights(version, profile.fsrsWeights)) ||
    !finiteWeights(version, candidateWeights)
  )
    return unavailable('invalid-weights');

  try {
    // 用工程实际的牌组调度器解析默认值、兼容旧向量及候选生效值，不在此维护第二套参数。
    const current = await DeckSchedulerPool.createScheduler(profile);
    const candidate = await DeckSchedulerPool.createScheduler({ ...profile, fsrsWeights: candidateWeights });
    if (version === 'FSRS-6') {
      const weights = Array.from(current.model.config.weights);
      const next = Array.from(candidate.model.config.weights);
      if ([weights, next].some(w => w.length !== 21 || !w.every(Number.isFinite)))
        return unavailable('invalid-weights');
      const scores = compareFsrs6(sample, weights, next, profile.enableShortTerm);
      return { ...context, status: 'compared', ...scores };
    }
    const score = (weights: ArrayLike<number>): Score => {
      const effective = Array.from(weights);
      if (!finiteWeights(version, effective)) throw Error('Invalid effective FSRS weights');
      const { logLoss, rmseBins } = new binding.FSRSBinding(effective).evaluate(sample.items, sample.cardIds);
      if (!Number.isFinite(logLoss) || !Number.isFinite(rmseBins)) throw Error('Non-finite FSRS evaluation');
      return { logLoss, rmseBins };
    };
    return {
      ...context,
      status: 'compared',
      current: score(current.model.config.weights),
      candidate: score(candidate.model.config.weights),
    };
  } catch {
    // 原生训练和同批评分有不同的数据要求。评分失败不覆盖训练结果或旧健康分。
    return unavailable('evaluation-failed');
  }
}
