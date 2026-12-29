import { cutoffLabel } from '../../core/day-cutoff';
/** 复习工作量只读模拟，按各牌组已生效的模型分开呈现估算和跳过原因。 */
import { t } from '../../core/i18n';
import { bindEstimate, type EstimateView } from './estimate-action';

type Workload = {
  cards: number;
  simulated: number;
  historyCount: number;
  skipped: { historyGap: number; missingFast: number; invalidState: number; modelError: number };
  results: Array<{ retention: number; total: number; peak: number; daily: number[] }>;
};

type WorkloadReport = Workload & {
  days: number;
  dayStartHour: number;
  models: Array<
    Workload & {
      version: 'FSRS-6' | 'FSRS-7';
      sampling: { deck: number; model: number; good: number };
    }
  >;
};

function results(group: Workload, days: number): string {
  if (!group.simulated || !group.results.length) return t('没有可模拟的卡片，估算不可用。');
  return group.results
    .map(row =>
      t('{0}% 平均 {1} 次/日，峰值 {2}', Math.round(row.retention * 100), (row.total / days).toFixed(1), row.peak),
    )
    .join(t('；'));
}

function chart(group: Workload, days: number) {
  const details = document.createElement('details');
  details.className = 'workload-chart';
  const label = document.createElement('summary');
  label.textContent = t('逐日工作量 · 第 1 天为今天，柱高表示评价次数');
  const scroll = document.createElement('div');
  const table = document.createElement('table');
  const header = document.createElement('tr');
  function heading(value: string, scope: string) {
    const th = document.createElement('th');
    th.scope = scope;
    th.textContent = value;
    return th;
  }
  header.append(heading(t('目标'), 'col'));
  for (let i = 1; i <= days; i++) header.append(heading(String(i), 'col'));
  table.append(header);
  const max = Math.max(1, ...group.results.map(row => row.peak));
  for (const row of group.results) {
    const tr = document.createElement('tr');
    tr.append(heading(Math.round(row.retention * 100) + '%', 'row'));
    for (const value of row.daily) {
      const td = document.createElement('td');
      const bar = document.createElement('span');
      bar.style.height = value ? Math.max(1, Math.round((42 * value) / max)) + 'px' : '0px';
      td.append(String(value), bar);
      tr.append(td);
    }
    table.append(tr);
  }
  scroll.append(table);
  details.append(label, scroll);
  return details;
}

function describe(report: WorkloadReport, preferenceHint: EstimateView['preferenceHint']): HTMLElement[] {
  const models = report.models.filter(model => model.version === 'FSRS-6');
  const lines: HTMLElement[] = [
    preferenceHint(
      t(
        '含今天共 {0} 个学习日，每日 {1} 换日。已模拟 {2}/{3} 张卡，范围内有 {4} 条历史评价。',
        report.days,
        cutoffLabel(report.dayStartHour),
        models[0]?.simulated ?? 0,
        report.cards,
        models[0]?.historyCount ?? 0,
      ),
    ),
  ];
  if (!models.length) lines.push(preferenceHint(t('没有可模拟的卡片，估算不可用。')));
  for (const model of models) {
    const { version, sampling, skipped } = model;
    const heading = preferenceHint('');
    const title = document.createElement('strong');
    title.textContent = t(
      '{0} · 模拟 {1}/{2} 张 · 历史评价 {3} 条',
      version,
      model.simulated,
      model.cards,
      model.historyCount,
    );
    heading.append(title);
    lines.push(heading, preferenceHint(results(model, report.days)));
    if (model.simulated) {
      lines.push(chart(model, report.days));
      lines.push(
        preferenceHint(
          t(
            '按本牌组评价抽样 {0} 张，按同模型评价抽样 {1} 张，无样本按“良好”估算 {2} 张。',
            sampling.deck,
            sampling.model,
            sampling.good,
          ),
        ),
      );
    }
    const reasons = [
      skipped.historyGap && t('历史不完整 {0} 张', skipped.historyGap),
      skipped.missingFast && t('缺少快轨 {0} 张', skipped.missingFast),
      skipped.invalidState && t('记忆状态无效 {0} 张', skipped.invalidState),
      skipped.modelError && t('模型计算失败 {0} 张', skipped.modelError),
    ].filter(Boolean);
    if (reasons.length) lines.push(preferenceHint(t('已跳过 · {0}', reasons.join(t('；')))));
  }
  lines.push(
    preferenceHint(t('只模拟已启用且未锁定的复习卡。沿用当前到期日，按已启用的抖动、轻松日和负载均衡调整后续间隔。')),
    preferenceHint(t('本牌组不足 50 条评价时，按范围内同模型的评价抽样。不计短期重复和每日上限。')),
  );
  return lines;
}

export function renderWorkload(folderId: string | null, view: EstimateView): HTMLElement {
  const { preferenceHint } = view;
  const host = document.createElement('div');
  host.className = 'preference-optimize';
  const simulate = document.createElement('button');
  simulate.type = 'button';
  simulate.textContent = t('模拟复习工作量');
  const status = document.createElement('div');
  status.style.minWidth = '0';
  status.style.width = '100%';
  status.setAttribute('role', 'status');
  status.style.flexBasis = '100%';
  const scope = folderId ? t('本牌组及子牌组') : t('全部牌组');
  host.append(
    simulate,
    preferenceHint(
      t('实验性估算 · {0}。使用已生效的设置，不含未保存的修改。各档百分比为假设目标留存率，仅供参考。', scope),
    ),
    status,
  );
  bindEstimate(
    view,
    host,
    simulate,
    status,
    t('正在模拟未来 30 天…'),
    async () =>
      describe(await window.reading.request<WorkloadReport>('simulateWorkload', { folderId }), preferenceHint),
    message => t('工作量估算不可用。{0}', message),
  );
  return host;
}
