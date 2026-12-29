/** 仅按当前生效的一套参数估算新卡的最低建议留存率，不读取或修改设置草稿。 */
import { t } from '../../core/i18n';
import { bindEstimate, type EstimateView } from './estimate-action';

type MinimumRetentionReport = {
  version: 'FSRS-6' | 'FSRS-7';
  source: 'default' | 'custom';
  recommendedRetention: number | null;
  minWorkloadIndex: number | null;
  horizonDays: number;
  samples: number;
  reason?: string;
};

function result(report: MinimumRetentionReport, preferenceHint: EstimateView['preferenceHint']): HTMLElement[] {
  const { version, source, recommendedRetention, minWorkloadIndex, horizonDays, samples, reason } = report;
  if (version !== 'FSRS-6') return [preferenceHint(t('最低建议留存率暂不可用。{0}', ''))];
  const parameterSource = source === 'custom' ? t('自定义模型参数') : t('模型默认参数');
  const label = preferenceHint(t('{0} · {1}', version, parameterSource));
  if (
    reason ||
    recommendedRetention === null ||
    minWorkloadIndex === null ||
    !Number.isFinite(recommendedRetention) ||
    recommendedRetention < 0.7 ||
    recommendedRetention > 0.97 ||
    !Number.isFinite(minWorkloadIndex) ||
    minWorkloadIndex <= 0 ||
    !Number.isSafeInteger(horizonDays) ||
    horizonDays <= 0 ||
    !Number.isSafeInteger(samples) ||
    samples <= 0
  ) {
    return [label, preferenceHint(t('最低建议留存率暂不可用。{0}', reason ?? ''))];
  }
  const summary = preferenceHint('');
  const value = document.createElement('strong');
  value.textContent = t('最低建议留存率约为 {0}%', Math.round(recommendedRetention * 100));
  summary.append(value);
  return [
    label,
    summary,
    preferenceHint(
      t(
        '每档模拟 {0} 张新卡，观察 {1} 天。最低单位记忆成本指数为 {2}。',
        samples,
        horizonDays,
        minWorkloadIndex.toFixed(4),
      ),
    ),
    preferenceHint(
      t('在 70% 至 97% 的目标留存率中比较单位记忆成本。首次评价为“良好”，随后按模型遗忘概率模拟“重来”或“良好”。'),
    ),
    preferenceHint(t('只估算长期复习，不计日内步骤、轻松日等额外调整。')),
  ];
}

export function renderMinimumRetention(folderId: string | null, view: EstimateView): HTMLElement {
  const { preferenceHint } = view;
  const host = document.createElement('div');
  host.className = 'preference-optimize';
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = t('估算最低建议留存率');
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  status.style.flexBasis = '100%';
  host.append(
    button,
    preferenceHint(
      folderId
        ? t('实验性新卡估算。仅使用本牌组已生效的参数，不合并子牌组。')
        : t('实验性新卡估算。仅使用已生效的全局默认配置，不合并各牌组。'),
    ),
    preferenceHint(t('建议值仅供参考，与历史评价通过率分开计算。不会修改设置或排程。')),
    status,
  );
  bindEstimate(
    view,
    host,
    button,
    status,
    t('正在估算最低建议留存率…'),
    async () =>
      result(await window.reading.request<MinimumRetentionReport>('minimumRetention', { folderId }), preferenceHint),
    reason => t('最低建议留存率暂不可用。{0}', reason),
  );
  return host;
}
