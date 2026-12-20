/** 卡片信息详情弹窗渲染与历史复习曲线绘制。 */
import { t } from '../../core/i18n';
import type * as M from '../../core/model';
import { tagLabel } from '../../core/tags';
import { prerequisiteSection } from '../primitives';
import { renderCardHistory } from './statistics-card-history';
import { renderCardCurve } from './statistics-card-curve';

export interface CardInfoHost {
  readonly dialog: HTMLDialogElement;
  readonly content: HTMLElement;
  readonly sectionOpen: Map<string, boolean>;
  sequence: number;
  activeCard: { id: string; horizon: number } | null;
  readonly studyRequest: M.StudyRequest;
  request: <T = unknown>(action: M.ActionName, payload?: unknown) => Promise<T>;
  prerequisiteChanged: (change: M.PrerequisiteChange) => void;
  memoryTree?: (id: string) => HTMLElement | null;
  embedded?: HTMLElement;
  historyCleanup: (() => void) | null;
  begin(title: string): void;
  openCard(id: string, horizon?: number, refresh?: boolean): Promise<void>;
  metric(host: HTMLElement, label: string, value: string | number | null | undefined): void;
  chart(
    title: string,
    points: Array<{ x: number; y: number; label: string }>,
    mode: 'line' | 'bars',
    maxY?: number,
    threshold?: number,
    color?: string,
  ): HTMLElement;
  el(tag: string, text?: string, className?: string): HTMLElement;
  date(value: string | number | Date | null | undefined): string;
  number(value: unknown): string;
}

export async function openCardInfo(host: CardInfoHost, id: string, horizon = 180, refresh = false): Promise<void> {
  host.historyCleanup?.();
  host.historyCleanup = null;
  const sequence = ++host.sequence,
    data = await host.request<M.CardInfoPayload>('cardInfo', { id, horizon, offset: 0, category: 'all' });
  if (sequence !== host.sequence || (refresh && !host.dialog.open)) return;
  host.begin(t('卡片信息 · {0}', data.title));
  host.activeCard = { id, horizon };
  host.content.append(host.el('p', data.path, 'preference-hint'));
  const memory = host.memoryTree?.(id);
  if (!memory && data.kind === 'cloze' && data.prerequisites)
    host.content.append(
      prerequisiteSection(id, data.prerequisites, {
        change: async input => {
          const result = await host.studyRequest('setPrerequisite', input);
          host.prerequisiteChanged(input);
          return result;
        },
      }),
    );
  const state = data.state;
  const seconds = (value: number | null | undefined) =>
    value === null || value === undefined
      ? '—'
      : Number(value) >= 3600
        ? t('{0} 小时', host.number(Number(value) / 3600))
        : t('{0} 分', host.number(Number(value) / 60));
  const status = (data.tags || []).includes('buried')
    ? t('已搁置')
    : data.reviewEnabled
      ? t('FSRS 复习')
      : data.pushEnabled
        ? (data.reviewCount ?? 0) > 0
          ? t('待办暂停')
          : t('待办中')
        : t('已完成');
  const tagText =
    data.tags
      .map((tag: string) =>
        tag === 'later' && data.laterCount
          ? 'later(' + data.laterCount + ')'
          : tag === 'leech' && data.leechCount
            ? tag + '(' + data.leechCount + ')'
            : tagLabel(tag),
      )
      .join('，') || t('无');
  const pushDays =
    data.pushIntervalMs === null || data.pushIntervalMs === undefined
      ? '—'
      : host.number(Number(data.pushIntervalMs) / 86400000);

  const section = (key: string, title: string) => {
    const wrapper = document.createElement(host.embedded ? 'details' : 'section');
    wrapper.className = 'card-info-section';
    wrapper.dataset.section = key;
    const heading = host.el('h4', title);
    if (wrapper instanceof HTMLDetailsElement) {
      wrapper.open = host.sectionOpen.get(key) ?? !memory;
      const summary = document.createElement('summary');
      summary.append(heading);
      wrapper.append(summary);
      wrapper.ontoggle = () => host.sectionOpen.set(key, wrapper.open);
    } else wrapper.append(heading);
    const body = host.el('div', '', 'card-info-section-body');
    wrapper.append(body);
    host.content.append(wrapper);
    return body;
  };
  const group = (key: string, title: string, rows: Array<[string, string]>) => {
    const body = section(key, title);
    const grid = host.el('div', '', 'statistics-metrics');
    for (const [label, value] of rows) host.metric(grid, label, value);
    body.append(grid);
  };
  if (memory) section('memory-tree', t('记忆树')).append(memory);
  group('reading', t('待办'), [
    [t('当前状态'), status],
    [t('待办优先级'), data.priority === null || data.priority === undefined ? t('继承') : String(data.priority)],
    [t('下次推送'), host.date(data.pushDueAt)],
    [t('待办算法间隔（天）'), pushDays],
    [t('已推送次数'), data.pushReps === null || data.pushReps === undefined ? '—' : String(data.pushReps)],
    [t('上次阅读'), host.date(data.pushLastReadAt)],
  ]);
  group('memory', t('记忆'), [
    [t('FSRS 模型'), data.settings.fsrsVersion],
    [t('已学次数'), String(state?.reps ?? 0)],
    [t('复习次数'), String(data.reviewCount ?? 0)],
    [t('遗忘次数'), String(state?.lapses ?? 0)],
    [t('稳定性（天）'), host.number(state?.stability)],
    [t('难度（1–10）'), host.number(state?.difficulty)],
    [t('当前可回忆率'), data.retrievability === null ? '—' : host.number(data.retrievability * 100) + '%'],
    [t('目标记忆率'), host.number(data.settings.desiredRetention * 100) + '%'],
    [t('最终排程间隔（天）'), host.number(data.intervalDays)],
    [t('FSRS 原始间隔（天）'), data.intervalDays === null ? '—' : host.number(state?.scheduledDays)],
    [t('距今距上次复习（天）'), data.elapsedDays === null ? '—' : host.number(data.elapsedDays)],
    [t('下次复习'), host.date(data.dueAt)],
    [t('上次复习'), host.date(state?.lastReviewAt)],
    [t('首次复习'), host.date(data.firstReviewAt)],
    [t('最近复习'), host.date(data.latestReviewAt)],
    [t('总用时'), seconds(data.totalSeconds)],
    [t('平均用时'), seconds(data.averageSeconds)],
  ]);
  group('card', t('卡片'), [
    [t('卡片编号'), data.id],
    [t('标签'), tagText],
    [t('创建时间'), host.date(data.createdAt)],
    [t('修改时间'), host.date(data.updatedAt)],
  ]);

  renderCardHistory(section('history', t('历史记录')), host, data, sequence, horizon);
  const curveSection = section('curve', t('遗忘曲线'));

  renderCardCurve(curveSection, host, data, sequence);
  const missingFast = data.memoryGap === 'missing-fast';
  const fastWarning = t('已学卡缺少 FSRS-7 快轨，记忆预测不可用。');
  const forecastSection = section('forecast', t('未来预测'));
  const toolbar = host.el('div', '', 'statistics-toolbar'),
    label = host.el('label', t('预测时间范围：')),
    select = document.createElement('select');
  for (const days of [30, 90, 180, 365, 1825, 3650]) select.append(new Option(t('{0} 天', days), String(days)));
  select.value = String(horizon);
  select.onchange = () => void host.openCard(id, Number(select.value));
  label.append(select);
  toolbar.append(label);
  forecastSection.append(toolbar);
  if (!missingFast)
    forecastSection.append(
      host.chart(
        t('记忆曲线预测'),
        data.curve.map(p => ({ x: p.days, y: p.probability * 100, label: t('{0} 天后', host.number(p.days)) })),
        'line',
        100,
        data.settings.desiredRetention * 100,
      ),
    );
  forecastSection.append(
    host.el(
      'p',
      missingFast
        ? fastWarning
        : data.curve.length
          ? t('按当前牌组参数预测，假设期间不再复习；虚线为目标记忆率。')
          : t('尚无已学习的记忆状态，完成复习后显示预测。'),
      'preference-hint',
    ),
  );
}
