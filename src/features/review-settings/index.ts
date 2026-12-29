import { cutoffOptions } from '../../core/day-cutoff';
/** 复习设置分区：FSRS 模型参数、牌组覆盖、一键优化、留存度测算与工作量模拟。 */
import { t } from '../../core/i18n';
import type { DailyLimitKey, ReviewSettings, StudySettings } from '../../core/settings';
import type { DeckConfiguration, OptimizeResult } from '../../core/model';
import { renderWorkload } from './workload';
import { renderMinimumRetention } from './minimum-retention';
import { preferenceHint } from '../../ui/preference-hint';
import { renderBatch, type BatchHost, type BatchView } from './optimize-batch';
import {
  optimizationStatusMessages,
  resolveOptimizeAssessment,
  trainingComparisonMessages,
} from './training-comparison';

export const manifest = {
  id: 'review-settings',
  title: '复习设置',
  publicExports: ['manifest', 'ReviewOptimizeState', 'ReviewSettingsHelpers', 'renderReviewSettings'],
  provides: ['ReviewSettingsTab'],
  consumes: [],
  emits: [],
  listens: [],
} as const;

export type ReviewOptimizeState = BatchView & {
  result: OptimizeResult | null;
  note: string;
  pendingWeights: number[] | null;
  training?: { stopping: boolean };
  modelDrafts?: Partial<Record<ReviewSettings['fsrsVersion'], string>>;
  restoredWeights?: string;
  compareTrainingSamples?: boolean;
  comparisonRequestedForResult?: boolean;
};

export type ReviewSettingsHelpers = {
  batchHost?: BatchHost;
  deck: DeckConfiguration | null;
  inherit: boolean;
  profile: ReviewSettings;
  container: () => HTMLElement;
  section: (name: string) => HTMLElement;
  hint: (text: string) => void;
  field: (
    label: string,
    key: keyof StudySettings,
    type: 'number' | 'checkbox' | 'select' | 'text',
    options?: Array<[string, string]>,
    range?: [number, number, number],
  ) => void;
  limitField: (label: string, key: DailyLimitKey) => void;
  collect: () => void;
  commit?: () => Promise<void>;
  rerender: () => void;
  breakInherit: () => void;
};

export function renderReviewSettings(state: ReviewOptimizeState, helpers: ReviewSettingsHelpers): void {
  const { deck, inherit, profile, container, section, hint, field, limitField, collect, rerender, breakInherit } =
    helpers;
  if (!deck) {
    section(t('回答按钮'));
    field(t('显示「困难」'), 'showHardRating', 'checkbox');
    field(t('显示「简单」'), 'showEasyRating', 'checkbox');
  }
  const stepField = (label: string, key: 'learningSteps' | 'relearningSteps') => {
    if (deck && inherit) return;
    const row = document.createElement('label');
    row.className = 'setting-row short-term-step';
    const text = document.createElement('span');
    text.textContent = label;
    const input = document.createElement('input');
    input.dataset.memory = key;
    input.onchange = () => void helpers.commit?.();
    input.setAttribute('aria-label', label);
    input.disabled = (!!deck && inherit) || !profile.enableShortTerm;
    input.value = (profile[key] || []).join(' ');
    input.placeholder = t('空格分隔，单位 s/m/h/d');
    row.append(text, input);
    container().append(row);
  };
  section(t('新卡片'));
  stepField(t('初学间隔'), 'learningSteps');
  if (!deck) {
    field(t('新卡片插入位置'), 'newOrder', 'select', [
      ['position', t('顺序插入（旧卡片在前）')],
      ['random', t('随机排列')],
    ]);
    hint(t('初学间隔里每一步到点后会再出现，走完才转成复习卡。'));
  }
  section(t('每日上限'));
  limitField(t('每天最多新卡'), 'newPerDay');
  limitField(t('每天最多复习'), 'reviewPerDay');
  if (!deck) {
    field(t('学习日开始时间（时）'), 'dayStartHour', 'select', cutoffOptions());
    field(t('实际日开始时间（时）'), 'actualDayStartHour', 'select', cutoffOptions());
    hint(t('学习日用于排程、额度和评分统计。实际日用于日记、新增和编辑日期。保留期按实际经过的小时计算。'));
    hint(t('0 张不出新卡或复习卡。已进入短期学习或重学的卡片不占用这两种额度。'));
  } else {
    hint(t('0 张不出卡。子牌组仍受各级父牌组的剩余额度限制。'));
  }
  section(t('遗忘'));
  stepField(t('重学间隔'), 'relearningSteps');
  field(t('学习提前限制（分钟，0 关闭）'), 'learnAheadMinutes', 'number', undefined, [0, 1440, 1]);
  field(t('新卡不受复习上限影响'), 'newCardsIgnoreReviewLimit', 'checkbox');
  field(t('新卡收集顺序'), 'newCardGatherOrder', 'select', [
    ['position', t('按位置（默认）')],
    ['deck', t('按目录')],
    ['deckThenRandom', t('按目录，组内当天随机')],
    ['lowest', t('位置最前的先')],
    ['highest', t('位置最后的先')],
    ['random', t('随机（当天稳定）')],
  ]);
  field(t('按目录分散出卡'), 'directoryDispersion', 'checkbox');
  field(t('仅今日追加新卡额度'), 'todayExtraNew', 'number', undefined, [0, 9999, 1]);
  field(t('仅今日追加复习额度'), 'todayExtraReview', 'number', undefined, [0, 9999, 1]);
  field(t('跨日学习与复习的混合'), 'interdayLearningMix', 'select', [
    ['mixed', t('与复习混合（默认）')],
    ['after', t('复习之后')],
    ['before', t('复习之前')],
  ]);
  hint(t('学习中（红色）的卡片在到期前这么多分钟内可以直接学，默认 20 分钟；填 0 表示必须等到点。'));
  field(t('leech 阈值'), 'leechThreshold', 'number', undefined, [0, 1000000, 1]);
  field(t('leech 处理'), 'leechAction', 'select', [
    ['suspend', t('暂停卡片并添加 leech 标签')],
    ['tag', t('只加 leech 标签')],
  ]);
  if (!deck) {
    field(t('搁置新卡阶段的直接先修父卡至下一学习日'), 'buryNew', 'checkbox');
    field(t('搁置复习阶段的直接先修父卡至下一学习日'), 'buryReview', 'checkbox');
    field(t('搁置学习中的直接先修父卡至下一学习日'), 'buryLearning', 'checkbox');
  }
  section(t('先修解锁'));
  field(t('记忆先修间隔（天）'), 'prerequisiteReviewDays', 'number', undefined, [1, 36500, 1]);
  if (!deck) {
    hint(t('忘记次数达到阈值就按上面的方式处理；阈值 0 表示不判定。默认 8 次。'));
    section(t('展示顺序'));
    field(t('新学/复习的先后顺序'), 'newReviewOrder', 'select', [
      ['mixed', t('学新与复习混合（默认）')],
      ['newFirst', t('新卡先出')],
      ['reviewFirst', t('复习先出')],
    ]);
    field(t('复习卡片排列顺序'), 'reviewOrder', 'select', [
      ['forgetting', t('最容易忘的先（默认）')],
      ['relative', t('相对超期（已过天数/计划间隔）')],
      ['intervals', t('按间隔（短的先）')],
      ['intervalsDesc', t('按间隔（长的先）')],
      ['ease', t('按难度（难的先）')],
      ['easeDesc', t('按难度（易的先）')],
      ['retrievability', t('按可提取度（低的先）')],
      ['retrievabilityDesc', t('按可提取度（高的先）')],
      ['due', t('按到期日期')],
      ['dueThenDeck', t('按到期日期，再按目录')],
      ['deckThenDue', t('按目录，再按到期日期')],
      ['added', t('按添加顺序（旧的先）')],
      ['addedDesc', t('按添加顺序（新的先）')],
      ['random', t('随机排列卡片')],
    ]);
    hint(t('学习/重学的卡片永远排在最前；「按到期日期」只影响复习卡的先后。'));
  }
  const reviewGroup = section('FSRS');
  if (!deck) hint(t('牌组默认使用这里的参数。可右键文件夹单独调整。'));
  const modelRow = document.createElement('label');
  modelRow.className = 'setting-row';
  const modelLabel = document.createElement('span');
  modelLabel.textContent = t('FSRS 模型');
  const model = document.createElement('select');
  model.dataset.setting = 'fsrsVersion';
  model.setAttribute('aria-label', modelLabel.textContent);
  for (const version of ['FSRS-6']) {
    const item = document.createElement('option');
    item.value = version;
    item.textContent = t('FSRS-6（默认，与 Anki 一致）');
    model.append(item);
  }
  model.value = profile.fsrsVersion;
  model.disabled = state.busy || (!!deck && inherit);
  modelRow.append(modelLabel, model);
  if (!deck || !inherit) container().append(modelRow);
  field(t('目标记忆率'), 'desiredRetention', 'number', undefined, [0.7, 0.99, 0.01]);
  field(t('最长复习间隔（天）'), 'maximumInterval', 'number', undefined, [1, 36500, 1]);
  field(t('启用短期学习步骤'), 'enableShortTerm', 'checkbox');
  if (deck) hint(t('此开关只影响当前牌组。未单独设置时使用全局默认值。'));
  hint(
    t(
      '默认启用：新卡按「初学间隔」按分钟再出现，走完才转成复习卡；关闭后新卡第一次回答就直接转成复习卡。关闭不会重置已有记忆状态。',
    ),
  );
  if (deck) {
    hint(t('到期日重排由「默认复习」统一控制。需要重排时，保存前会先显示预览。'));
  } else {
    field(t('更改参数后重新计算到期日'), 'rescheduleOnChange', 'checkbox');
    hint(t('默认关闭。开启后，保存影响排程的 FSRS 参数前会先预览到期日变化。取消会放弃本次修改。'));
    section(t('负载均衡'));
    field(t('启用负载均衡'), 'loadBalance', 'checkbox');
    hint(
      t(
        '复习卡的下次到期日会在 fuzz 区间内按「到期量少」加权挑一天，把未来每天的到期量摊平；间隔超过 90 天的卡片也参与均衡。这只影响下次到期日，不改变今天已到期的卡和今天的出卡顺序。',
      ),
    );
  }
  const weightsRow = document.createElement('label');
  weightsRow.className = 'setting-row parameter-row';
  if (deck && inherit) weightsRow.hidden = true;
  const weightsText = document.createElement('span');
  weightsText.textContent = t('FSRS 参数');
  const weightsInput = document.createElement('textarea');
  weightsInput.dataset.memory = 'fsrsWeights';
  weightsInput.onchange = () => void helpers.commit?.();
  weightsInput.setAttribute('aria-label', t('FSRS 参数'));
  weightsInput.disabled = !!deck && inherit;
  weightsInput.value = state.restoredWeights ?? (profile.fsrsWeights || []).join(', ');
  state.restoredWeights = undefined;
  weightsInput.placeholder = t('留空使用所选模型的默认参数');
  if (state.pendingWeights) {
    weightsInput.value = state.pendingWeights.join(', ');
    state.pendingWeights = null;
  }
  // 草稿随设置窗口销毁。收集前先换成目标模型的文本，避免将旧权重写入新模型。
  model.onchange = () => {
    const next = model.value;
    if (next !== 'FSRS-6') return;
    if (next === profile.fsrsVersion || state.busy) return;
    const drafts = (state.modelDrafts ??= {});
    drafts[profile.fsrsVersion] = weightsInput.value;
    const inherited = deck?.inherited?.fsrsVersion === next ? deck.inherited.fsrsWeights.join(', ') : '';
    weightsInput.value = drafts[next] ?? inherited;
    state.restoredWeights = weightsInput.value;
    state.result = null;
    state.pendingWeights = null;
    state.note = '';
    collect();
    rerender();
    void helpers.commit?.();
  };
  weightsRow.append(weightsText, weightsInput);
  container().append(weightsRow);
  hint(t('参数沿用导入值，也可手动粘贴。清空参数可使用 FSRS-6 默认值；修改设置不重置已学进度。'));
  if (state.modelDrafts)
    hint(t('已切换模型。当前窗口保留各模型草稿，只保存所选模型的参数。建议在默认复习中执行「一键层级优化全部」。'));

  const optimizeRow = document.createElement('div');
  optimizeRow.className = 'preference-optimize';
  const progress = document.createElement('div');
  progress.className = 'progress is-indeterminate';
  progress.hidden = true;
  const progressFill = document.createElement('span');
  progress.append(progressFill);
  const hideProgress = () => {
    progress.hidden = true;
    progress.classList.add('is-indeterminate');
    progressFill.style.width = '';
  };

  const runOptimize = () =>
    void (async () => {
      if (state.busy) return;
      state.busy = true;
      state.result = null;
      const compareTrainingSamples = state.compareTrainingSamples === true;
      let seconds = 0;
      let timer: ReturnType<typeof setInterval> | undefined;
      try {
        try {
          collect();
        } catch (reason) {
          state.note = t('无法开始优化：{0}', reason instanceof Error ? reason.message : String(reason));
          return;
        }
        if (profile.fsrsVersion === 'FSRS-6') state.training = { stopping: false };
        state.note = t('正在用全部符合条件的记录优化参数…');
        rerender();
        const live = document.querySelector('#preferences .progress') as HTMLElement | null;
        if (live) live.hidden = false;
        timer = setInterval(() => {
          if (state.training?.stopping) return;
          seconds++;
          const note = document.querySelector('#preferences .preference-optimize .preference-hint');
          if (note) note.textContent = t('正在本地计算参数优化… 已用 {0} 秒', seconds);
        }, 1000);
        try {
          const result = await window.reading.request<OptimizeResult | { cancelled: true }>('optimizeDeck', {
            folderId: deck ? deck.folderId : null,
            modelVersion: profile.fsrsVersion,
            enableShortTerm: profile.enableShortTerm,
            currentWeights: profile.fsrsWeights?.length ? profile.fsrsWeights : null,
            evaluate: false,
            ...(compareTrainingSamples ? { compareTrainingSamples: true } : {}),
          });
          if ('cancelled' in result) {
            state.note = t('已取消');
            return;
          }
          state.result = result;
          state.comparisonRequestedForResult = compareTrainingSamples;
          state.note = t(
            '输入 {0} 张卡、{1} 条评价，生成 {2} 个训练样本。耗时 {3} 秒。点「应用优化参数」应用结果。',
            state.result.cardCount,
            state.result.reviewCount,
            state.result.trainingItemCount,
            (state.result.durationMs / 1000).toFixed(1),
          );
        } catch (reason) {
          state.note = reason instanceof Error ? reason.message : String(reason);
        }
      } finally {
        if (timer) clearInterval(timer);
        state.training = undefined;
        state.busy = false;
        hideProgress();
        rerender();
      }
    })();

  const runRetention = () =>
    void (async () => {
      if (state.busy) return;
      state.busy = true;
      try {
        state.note = t('正在统计记忆保留率…');
        rerender();
        try {
          type RetentionRow = { total: number; rate: number; pass: number };
          const report = await window.reading.request<{
            overall: RetentionRow;
            byDifficulty: { hard: RetentionRow; easy: RetentionRow };
            byInterval?: { young: RetentionRow; mature: RetentionRow };
            periods: Array<RetentionRow & { label: string }>;
            durationMs: number;
          }>('retentionReport', {
            folderId: deck ? deck.folderId : null,
          });
          const pct = (row: RetentionRow) =>
            row.total ? (row.rate * 100).toFixed(1) + '%（' + row.pass + '/' + row.total + '）' : '—';
          const lines = [t('总通过率：{0}', pct(report.overall))]
            .concat([
              t('欠熟练（难度>5）：{0}', pct(report.byDifficulty.hard)),
              t('已熟练（难度≤5）：{0}', pct(report.byDifficulty.easy)),
            ])
            .concat(
              report.byInterval
                ? [
                    t('年轻卡（间隔<21 天）：{0}', pct(report.byInterval.young)),
                    t('成熟卡（间隔≥21 天）：{0}', pct(report.byInterval.mature)),
                  ]
                : [],
            )
            .concat(report.periods.map(row => row.label + '：' + pct(row)));
          state.note = t('记忆保留率（只计间隔≥1天的复习，{0} ms）——{1}', report.durationMs, lines.join('；'));
        } catch (reason) {
          state.note = reason instanceof Error ? reason.message : String(reason);
        }
      } finally {
        state.busy = false;
        rerender();
      }
    })();

  const optimizeButton = document.createElement('button');
  optimizeButton.type = 'button';
  optimizeButton.textContent = deck ? t('一键优化本牌组参数') : t('优化全局默认参数');
  optimizeButton.disabled = state.busy;
  optimizeButton.onclick = () => runOptimize();

  const comparisonOption = document.createElement('label');
  const compareCheckbox = document.createElement('input');
  compareCheckbox.type = 'checkbox';
  compareCheckbox.checked = state.compareTrainingSamples === true;
  compareCheckbox.disabled = state.busy;
  compareCheckbox.onchange = () => {
    state.compareTrainingSamples = compareCheckbox.checked;
  };
  comparisonOption.append(compareCheckbox, t('同时比较当前参数'));

  const evaluateButton = document.createElement('button');
  evaluateButton.type = 'button';
  evaluateButton.textContent = t('测算留存度');
  evaluateButton.disabled = state.busy;
  evaluateButton.onclick = () => runRetention();

  const optimizeStatus = preferenceHint(
    state.note ||
      (deck
        ? t(
            '根据本牌组（含子牌组）的复习历史训练参数（完整历史，本地计算）；结果只作预览，点击「应用优化参数」后生效。其他牌组不受影响。',
          )
        : t(
            '根据全部牌组的复习历史训练全局默认参数（完整历史，本地计算）；点击「应用优化参数」后生效。留存度为即时统计。',
          )),
  );

  optimizeRow.append(optimizeButton, comparisonOption, evaluateButton, progress, optimizeStatus);
  const task = state.training;
  if (task) {
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = t('取消训练');
    cancel.hidden = false;
    cancel.disabled = task.stopping;
    cancel.onclick = async () => {
      if (task !== state.training || task.stopping) return;
      task.stopping = cancel.disabled = true;
      try {
        const accepted = await window.reading.cancelTraining();
        if (state.training === task)
          optimizeStatus.textContent = accepted ? t('正在停止训练，原参数保持不变。') : t('正在等待训练结果…');
      } catch (error) {
        if (state.training !== task) return;
        task.stopping = cancel.disabled = false;
        optimizeStatus.textContent = error instanceof Error ? error.message : String(error);
      }
    };
    optimizeRow.append(cancel, preferenceHint(t('取消将丢弃本次训练结果，原参数保持不变。')));
  }
  if (state.result) {
    if (state.comparisonRequestedForResult)
      optimizeRow.append(...trainingComparisonMessages(state.result.comparison).map(preferenceHint));
    optimizeRow.append(...optimizationStatusMessages(state.result).map(preferenceHint));
  }

  if (!deck) {
    const reschedule = 'rescheduleOnChange' in profile && profile.rescheduleOnChange === true;
    optimizeRow.append(renderBatch(state, reschedule, rerender, helpers.batchHost));
  }
  if (state.result) {
    const fillButton = document.createElement('button');
    fillButton.type = 'button';
    fillButton.textContent = t('应用优化参数');
    fillButton.onclick = () => {
      if (!state.result) return;
      try {
        collect();
      } catch (reason) {
        state.note = t('无法填入参数：{0}', reason instanceof Error ? reason.message : String(reason));
        rerender();
        return;
      }
      const assessment = resolveOptimizeAssessment(state.result, profile.fsrsVersion);
      if (assessment.eligibility === 'blocked') {
        state.note =
          assessment.reason === 'comparison-unavailable'
            ? t('尚未完成同一批有效训练样本的比较，不能写入候选参数。')
            : assessment.reason === 'health-error'
              ? t('健康检查运行失败，本次结果不能写入；请重新优化。')
              : t('同一批有效训练样本上拟合未改善，不能写入候选参数。');
        rerender();
        return;
      }
      if (
        assessment.eligibility === 'confirm-required' &&
        !window.confirm(
          t('时间切分健康检查未通过：候选参数在留出样本上的对数损失不优于当前基准。确定仍要手动应用优化参数？'),
        )
      ) {
        state.note = t('已取消应用：健康检查未通过，参数草稿未改动。');
        rerender();
        return;
      }
      if (deck && inherit) breakInherit();
      state.pendingWeights = state.result.weights;
      state.note = '';
      rerender();
      void helpers.commit?.();
    };
    optimizeRow.append(fillButton);
  }
  const scope = deck?.folderId ?? null;
  const version = profile.fsrsVersion;
  const view = {
    preferenceHint,
    busy: () => state.busy,
    current: () => profile.fsrsVersion === version && (helpers.batchHost?.current() ?? true),
  };
  reviewGroup.append(optimizeRow, renderMinimumRetention(scope, view), renderWorkload(scope, view));
}
