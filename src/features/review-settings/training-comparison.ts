/** 生成 FSRS 只读同批比较与健康检查状态展示，不直接决定参数写入。 */
import { t } from '../../core/i18n';
import {
  FSRS_HEALTH_CHECK_SAMPLE_THRESHOLD,
  type OptimizeAssessment,
  type OptimizeEligibility,
  type OptimizeReason,
  type OptimizeRequest,
  type OptimizeResult,
  type OptimizationHealthStatus,
  type TrainingSampleComparison,
} from '../../core/model';

export function comparisonImprovesFit(comparison: TrainingSampleComparison | undefined): boolean {
  if (!comparison || comparison.status !== 'compared' || comparison.method !== 'same-training-samples') return false;
  const { current, candidate } = comparison;
  return (
    [current.logLoss, current.rmseBins, candidate.logLoss, candidate.rmseBins].every(Number.isFinite) &&
    candidate.logLoss < comparison.current.logLoss
  );
}

/** 旧 Worker 未返回 assessment 时按同样判据保守推导；样本超过门槛却无健康记录时按不可写入处理。 */
export function resolveOptimizeAssessment(
  result: OptimizeResult,
  modelVersion: OptimizeRequest['modelVersion'],
): OptimizeAssessment {
  if (result.assessment) return result.assessment;
  const fitImproved = comparisonImprovesFit(result.comparison);
  let healthStatus: OptimizationHealthStatus;
  let healthChecked = false;
  if (modelVersion !== 'FSRS-6') healthStatus = 'unsupported-model';
  else if (result.trainingItemCount <= FSRS_HEALTH_CHECK_SAMPLE_THRESHOLD) healthStatus = 'skipped-low-samples';
  else {
    healthStatus = 'error';
    healthChecked = true;
  }
  let eligibility: OptimizeEligibility;
  let reason: OptimizeReason;
  if (healthStatus === 'error') {
    eligibility = 'blocked';
    reason = 'health-error';
  } else if (fitImproved) {
    eligibility = 'adoptable';
    reason = 'fit-improved';
  } else {
    eligibility = 'blocked';
    reason = result.comparison?.status === 'compared' ? 'no-improvement' : 'comparison-unavailable';
  }
  return {
    modelVersion,
    trainingItemCount: result.trainingItemCount,
    healthStatus,
    healthChecked,
    candidateLogLoss: null,
    baselineLogLoss: null,
    fitImproved,
    eligibility,
    reason,
  };
}

export function trainingComparisonMessages(comparison: TrainingSampleComparison | undefined): string[] {
  if (comparison?.status === 'not-compared' && comparison.reason === 'model-mismatch')
    return [t('无法比较：所选模型与当前生效模型不同。仍可预览训练结果。')];

  if (
    comparison?.status !== 'compared' ||
    comparison.method !== 'same-training-samples' ||
    !Number.isSafeInteger(comparison.sampleCount) ||
    comparison.sampleCount < 1 ||
    ![
      comparison.current?.logLoss,
      comparison.current?.rmseBins,
      comparison.candidate?.logLoss,
      comparison.candidate?.rmseBins,
    ].every(Number.isFinite)
  ) {
    return [t('无法比较这批历史记录的评分。仍可预览训练结果。')];
  }

  const { current, candidate } = comparison;
  return [
    t('同一批 {0} 个训练样本；只比较历史拟合，分数越低越好。不自动应用。', comparison.sampleCount),
    t('当前生效参数：对数损失 {0}，分箱 RMSE {1}。', current.logLoss.toFixed(3), current.rmseBins.toFixed(3)),
    t('候选参数：对数损失 {0}，分箱 RMSE {1}。', candidate.logLoss.toFixed(3), candidate.rmseBins.toFixed(3)),
  ];
}

/** 健康检查状态与采用门禁提示；与同批拟合展示分列，未检查或不支持绝不写成通过。 */
export function optimizationStatusMessages(result: OptimizeResult): string[] {
  const modelVersion = result.assessment?.modelVersion ?? (result.weights.length === 34 ? 'FSRS-7' : 'FSRS-6');
  const assessment = resolveOptimizeAssessment(result, modelVersion);
  const lines: string[] = [];
  if (assessment.healthStatus === 'skipped-low-samples')
    lines.push(t('样本不足，未进行健康检查（有效训练样本 {0} 不超过 300）。', assessment.trainingItemCount));
  else if (assessment.healthStatus === 'unsupported-model')
    lines.push(t('当前模型暂不支持健康检查；同一批样本拟合改善后可手动采用。'));
  else if (assessment.healthStatus === 'passed')
    lines.push(t('时间切分健康检查通过（有效训练样本 {0}）。', assessment.trainingItemCount));
  else if (assessment.healthStatus === 'failed')
    lines.push(
      t(
        '时间切分健康检查未通过：候选参数在留出样本上的对数损失不优于当前基准。批量优化会自动跳过；单组填写须再次确认。',
      ),
    );
  else if (assessment.healthStatus === 'error') lines.push(t('健康检查运行失败，本次结果不能写入；请重新优化。'));
  if (assessment.eligibility === 'blocked') {
    if (assessment.reason === 'comparison-unavailable')
      lines.push(t('尚未完成同一批有效训练样本的比较，不能写入候选参数。'));
    else if (assessment.reason === 'no-improvement')
      lines.push(t('同一批有效训练样本上拟合未改善，不能写入候选参数。'));
  }
  if (assessment.eligibility === 'confirm-required')
    lines.push(t('健康检查未通过：点「填入优化参数」后必须再次确认，才会把候选值填入草稿。'));
  return lines;
}
