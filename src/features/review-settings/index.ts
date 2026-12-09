/** 复习设置分区：FSRS 模型参数、牌组覆盖、一键优化、留存度测算与工作量模拟。 */
import { t } from '../../core/i18n';
import type { DailyLimitKey, ReviewSettings, StudySettings } from '../../core/settings';
import type { DeckConfiguration, OptimizeResult } from '../../core/model';
import { preferenceHint } from '../../ui/preference-kit';

export const manifest = {
  id: 'review-settings',
  title: '复习设置',
  publicExports: ['manifest', 'ReviewOptimizeState', 'ReviewSettingsHelpers', 'renderReviewSettings'],
  provides: ['ReviewSettingsTab'],
  consumes: [],
  emits: [],
  listens: [],
} as const;

export type ReviewOptimizeState = {
  result: OptimizeResult | null;
  note: string;
  pendingWeights: number[] | null;
  busy: boolean;
};

export type ReviewSettingsHelpers = {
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
    input.setAttribute('aria-label', label);
    input.disabled = (!!deck && inherit) || !profile.enableShortTerm;
    input.value = (profile[key] || []).join(' ');
    input.placeholder = t('例如：1m 10m（可写 s/m/h/d）');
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
    field(t('待办和记忆的学习日'), 'dayStartHour', 'number', undefined, [0, 23, 1]);
    hint(t('「新的一天」默认凌晨 4 点：每日上限从这里重新计数，搁置也是挪到下一个这个时间点。'));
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
  field(t('记忆难点（leech）阈值'), 'leechThreshold', 'number', undefined, [0, 1000000, 1]);
  field(t('记忆难点（leech）处理'), 'leechAction', 'select', [
    ['suspend', t('暂停卡片并添加 leech 标签')],
    ['tag', t('只加 leech 标签')],
  ]);
  field(t('搁置新的关联卡片到次日'), 'buryNew', 'checkbox');
  field(t('搁置待复习的关联卡片到次日'), 'buryReview', 'checkbox');
  field(t('搁置跨日学习中的关联卡片到次日'), 'buryLearning', 'checkbox');
  hint(
    t(
      '关联卡片＝关联树里与这张卡相连的父/子检测卡。有子卡被搁置时父卡会一起搁置，其它没被搁置的子卡不受影响；搁置只是挪到明天零点，不改记忆状态。',
    ),
  );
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
  field(t('FSRS 模型'), 'fsrsVersion', 'select', [
    ['FSRS-6', t('FSRS-6（默认，与 Anki 一致）')],
    ['FSRS-7', t('FSRS-7（实验性，默认权重未冻结）')],
  ]);
  field(t('目标记忆率'), 'desiredRetention', 'number', undefined, [0.7, 0.99, 0.01]);
  field(t('最长复习间隔（天）'), 'maximumInterval', 'number', undefined, [1, 36500, 1]);
  field(t('启用短期学习步骤'), 'enableShortTerm', 'checkbox');
  if (deck) hint(t('此开关只影响当前牌组。未单独设置时使用全局默认值。'));
  hint(
    t(
      '默认启用：新卡按「初学间隔」按分钟再出现，走完才转成复习卡；关闭后新卡第一次回答就直接转成复习卡。关闭不会重置已有记忆状态。',
    ),
  );
  field(t('更改参数后重新计算到期日'), 'rescheduleOnChange', 'checkbox');
  hint(
    t(
      'Anki 的「更改时将卡片重新排程」。打开后，保存 FSRS 参数会按新参数重算复习卡的到期日（不改记忆状态）；默认关闭。',
    ),
  );
  if (!deck) {
    section(t('负载均衡'));
    field(t('启用负载均衡'), 'loadBalance', 'checkbox');
    hint(
      t(
        '复习卡的下次到期日会在 fuzz 区间内按「到期量少」加权挑一天，把未来每天的到期量摊平；间隔超过 90 天的卡片不参与。这只影响下次到期日，不改变今天已到期的卡和今天的出卡顺序。',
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
  weightsInput.setAttribute('aria-label', t('FSRS 参数'));
  weightsInput.disabled = !!deck && inherit;
  weightsInput.value = (profile.fsrsWeights || []).join(', ');
  weightsInput.placeholder = t('留空使用所选模型的默认参数');
  if (state.pendingWeights) {
    weightsInput.value = state.pendingWeights.join(', ');
    state.pendingWeights = null;
  }
  weightsRow.append(weightsText, weightsInput);
  container().append(weightsRow);
  hint(t('参数沿用导入值，也可手动粘贴。切换模型时，可清空参数以使用该模型默认值；修改设置不重置已学进度。'));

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
      let seconds = 0;
      let timer: ReturnType<typeof setInterval> | undefined;
      try {
        try {
          collect();
        } catch (reason) {
          state.note = t('无法开始优化：{0}', reason instanceof Error ? reason.message : String(reason));
          return;
        }
        state.note = t('正在用全部符合条件的记录优化参数…');
        rerender();
        const live = document.querySelector('#preferences .progress') as HTMLElement | null;
        if (live) live.hidden = false;
        timer = setInterval(() => {
          seconds++;
          const note = document.querySelector('#preferences .preference-optimize .preference-hint');
          if (note) note.textContent = t('正在本地计算参数优化… 已用 {0} 秒', seconds);
        }, 1000);
        try {
          state.result = await window.reading.request<OptimizeResult>('optimizeDeck', {
            folderId: deck ? deck.folderId : null,
            modelVersion: profile.fsrsVersion,
            enableShortTerm: profile.enableShortTerm,
            currentWeights: profile.fsrsWeights?.length ? profile.fsrsWeights : null,
            evaluate: false,
          });
          state.note = t(
            '输入 {0} 张卡、{1} 条评价，生成 {2} 个训练样本。耗时 {3} 秒。点「填入优化参数」应用结果。',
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
          const report = await window.reading.request<any>('retentionReport', {
            folderId: deck ? deck.folderId : null,
          });
          const pct = (row: any) =>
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
            .concat(report.periods.map((row: any) => row.label + '：' + pct(row)));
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
  optimizeButton.textContent = deck ? t('一键优化本牌组参数') : t('一键优化参数（实验性）');
  optimizeButton.disabled = state.busy;
  optimizeButton.onclick = () => runOptimize();

  const evaluateButton = document.createElement('button');
  evaluateButton.type = 'button';
  evaluateButton.textContent = t('测算留存度');
  evaluateButton.disabled = state.busy;
  evaluateButton.onclick = () => runRetention();

  const optimizeStatus = preferenceHint(
    state.note ||
      (deck
        ? t(
            '根据本牌组（含子牌组）的复习历史训练参数（完整历史，本地计算）；结果只作预览，保存后才生效。其他牌组不受影响。',
          )
        : t('根据全部牌组的复习历史训练全局默认参数（完整历史，本地计算）；保存后生效。留存度为即时统计。')),
  );

  const simulate = document.createElement('button');
  simulate.type = 'button';
  simulate.textContent = t('模拟复习工作量');
  simulate.disabled = state.busy;
  simulate.onclick = async () => {
    simulate.disabled = true;
    optimizeStatus.textContent = t('正在模拟未来 30 天…');
    try {
      const report = await window.reading.request<{
        cards: number;
        days: number;
        historyCount: number;
        results: { retention: number; total: number; peak: number }[];
      }>('simulateWorkload', { folderId: deck?.folderId });
      const ratings = report.historyCount
        ? t('按 {0} 条历史评价的比例抽样', report.historyCount)
        : t('暂无历史，按每次答「良好」估算');
      optimizeStatus.textContent = t(
        '{0} 张卡 · {1}。沿用首次到期日，每天处理到期卡，忽略分钟步骤。{2}',
        report.cards,
        ratings,
        report.results
          .map(row =>
            t(
              '{0}% 平均 {1} 次/日，峰值 {2}',
              Math.round(row.retention * 100),
              (row.total / report.days).toFixed(1),
              row.peak,
            ),
          )
          .join(t('；')),
      );
    } catch (error) {
      optimizeStatus.textContent = String(error);
    } finally {
      simulate.disabled = false;
    }
  };
  optimizeRow.append(optimizeButton, evaluateButton, simulate, progress, optimizeStatus);

  if (!deck) {
    const globalRow = document.createElement('div');
    globalRow.className = 'preference-optimize';
    const globalButton = document.createElement('button');
    globalButton.type = 'button';
    globalButton.textContent = t('一键全局优化（逐个牌组）');
    globalButton.disabled = state.busy;
    globalButton.onclick = () =>
      void (async () => {
        if (state.busy) return;
        if (
          !window.confirm(
            t('将对每个有复习记录的牌组分别训练并写入该牌组的参数（各牌组参数互不影响）。可能耗时数分钟，继续？'),
          )
        )
          return;
        state.busy = true;
        state.note = t('正在读取牌组清单…');
        rerender();
        try {
          const decks =
            await window.reading.request<Array<{ folderId: string; title: string; count: number }>>('optimizeDeckList');
          if (!decks.length) throw Error(t('没有复习记录达到训练要求的牌组。'));
          const bar = document.querySelector('#preferences .progress') as HTMLElement | null;
          const fill = bar?.querySelector('span') as HTMLElement | null;
          if (bar && fill) {
            bar.hidden = false;
            bar.classList.remove('is-indeterminate');
            fill.style.width = '0%';
          }
          const done: any[] = [];
          const failed: any[] = [];
          for (let index = 0; index < decks.length; index++) {
            const item = decks[index];
            state.note = t('正在优化 {0}/{1}：{2}（{3} 条）…', index + 1, decks.length, item.title, item.count);
            const note = document.querySelector('#preferences .preference-optimize .preference-hint');
            if (note) note.textContent = state.note;
            try {
              const result = await window.reading.request<OptimizeResult>('optimizeDeckApply', {
                folderId: item.folderId,
              });
              done.push({ title: item.title, reviewCount: result.reviewCount, durationMs: result.durationMs });
            } catch (reason) {
              failed.push({ title: item.title, error: reason instanceof Error ? reason.message : String(reason) });
            }
            if (fill) fill.style.width = Math.round(((index + 1) / decks.length) * 100) + '%';
          }
          state.note =
            t('全局优化完成：') +
            done.length +
            '/' +
            decks.length +
            t(' 个牌组已各自训练并写入') +
            (failed.length
              ? t('；失败 ') +
                failed.length +
                t(' 个：') +
                failed.map(item => item.title + '（' + item.error + '）').join('、')
              : '') +
            '。' +
            done
              .map(item =>
                t('{0}（{1} 条 / {2} 秒）', item.title, item.reviewCount, (item.durationMs / 1000).toFixed(1)),
              )
              .join('；');
        } catch (reason) {
          state.note = reason instanceof Error ? reason.message : String(reason);
        } finally {
          state.busy = false;
          hideProgress();
          rerender();
        }
      })();
    const globalNote = preferenceHint(
      t('按各牌组当前的 FSRS 模型分别训练并保存参数。每组使用本级卡片的全部可用复习记录。'),
    );
    globalRow.append(globalButton, globalNote);
    optimizeRow.append(globalRow);
  }
  if (state.result) {
    const fillButton = document.createElement('button');
    fillButton.type = 'button';
    fillButton.textContent = t('填入优化参数');
    fillButton.onclick = () => {
      if (!state.result) return;
      try {
        collect();
      } catch (reason) {
        state.note = t('无法填入参数：{0}', reason instanceof Error ? reason.message : String(reason));
        rerender();
        return;
      }
      if (deck && inherit) breakInherit();
      state.pendingWeights = state.result.weights;
      state.note = t('已填入优化参数，检查后点“保存设置”生效（保存前不影响现有复习排程）。');
      rerender();
    };
    optimizeRow.append(fillButton);
  }
  reviewGroup.append(optimizeRow);
}
