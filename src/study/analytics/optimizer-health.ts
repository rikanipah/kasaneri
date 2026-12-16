/** FSRS 优化采用资格：按有效训练样本数分流健康检查，统一生成状态与告警理由。 */
import type {
  OptimizeAssessment,
  OptimizeEligibility,
  OptimizeReason,
  OptimizeRequest,
  OptimizationHealthStatus,
  TrainingSampleComparison,
} from '../../core/model';

/** FSRS-6 默认向量仅用于没有可用当前权重时的健康检查基准，不写入任何牌组。 */
export const FSRS6_DEFAULT_BASELINE_WEIGHTS = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483,
  0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

export function comparisonImprovesFit(comparison: TrainingSampleComparison | undefined): boolean {
  if (!comparison || comparison.status !== 'compared' || comparison.method !== 'same-training-samples') return false;
  const { current, candidate } = comparison;
  return (
    [current.logLoss, current.rmseBins, candidate.logLoss, candidate.rmseBins].every(Number.isFinite) &&
    candidate.logLoss < current.logLoss
  );
}

export function buildOptimizeAssessment(input: {
  modelVersion: OptimizeRequest['modelVersion'];
  trainingItemCount: number;
  healthStatus: OptimizationHealthStatus;
  healthChecked: boolean;
  candidateLogLoss: number | null;
  baselineLogLoss: number | null;
  comparison: TrainingSampleComparison | undefined;
}): OptimizeAssessment {
  const fitImproved = comparisonImprovesFit(input.comparison);
  let eligibility: OptimizeEligibility;
  let reason: OptimizeReason;
  if (input.healthStatus === 'error') {
    eligibility = 'blocked';
    reason = 'health-error';
  } else if (fitImproved) {
    if (input.healthStatus === 'failed') {
      eligibility = 'confirm-required';
      reason = 'health-failed';
    } else {
      eligibility = 'adoptable';
      reason = 'fit-improved';
    }
  } else {
    eligibility = 'blocked';
    reason = input.comparison?.status === 'compared' ? 'no-improvement' : 'comparison-unavailable';
  }
  return {
    modelVersion: input.modelVersion,
    trainingItemCount: input.trainingItemCount,
    healthStatus: input.healthStatus,
    healthChecked: input.healthChecked,
    candidateLogLoss: input.candidateLogLoss,
    baselineLogLoss: input.baselineLogLoss,
    fitImproved,
    eligibility,
    reason,
  };
}
