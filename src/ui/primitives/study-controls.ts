/** 渲染评分按钮、队列数量和复习显示开关。 */
import { t, getLocale } from '../../core/i18n';
import type { HighlightKey, HighlightVisibility, StudySnapshot, TreeNode } from '../../core/model';
import { isHighlightControlVisible, isHighlightToggleActive } from '../../core/settings';
import type { CommandId } from '../../core/settings';
import { setIcon } from './icons';

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export type StudyAnswer = { rating?: 1 | 2 | 3 | 4; action?: 'read' | 'later' | 'soon' | 'dismiss' };
type ShortcutTitle = (label: string, command: CommandId) => string;

interface StudyControlsState {
  study: StudySnapshot | null;
  current: Pick<TreeNode, 'id' | 'kind'> | null;
  pinnedReturnCardId: string | null;
  answerShown: boolean;
  busy: boolean;
  editing: boolean;
  canUndo: boolean;
  highlights: HighlightVisibility;
  systemZone?: boolean;
}

interface StudyControlsActions {
  shortcutTitle: ShortcutTitle;
  ratingAvailable(rating: 1 | 2 | 3 | 4): boolean;
  grade(answer: StudyAnswer): void;
  revealAnswer(): void;
  returnToCard(id: string): void;
  returnToPinnedCard(id: string): void;
  clearPinnedReturnCard(): void;
  refresh(): void;
  enroll(id: string): void;
}

function intervalText(dueAt: number, days?: number): string {
  if (days !== undefined) return t('{0} 天', days);
  const minutes = Math.max(1, Math.round((dueAt - Date.now()) / 60000));
  if (minutes < 60) return t('{0} 分', minutes);
  if (minutes < 1440) return t('{0} 小时', +(minutes / 60).toFixed(1));
  return t('{0} 天', +(minutes / 1440).toFixed(1));
}

export function renderStudyToggles(
  study: StudySnapshot | null,
  shortcutTitle: ShortcutTitle,
  opensReviewZone: boolean,
): void {
  for (const [id, mode, label, start, exit, graphic, command] of [
    ['toggle-review', 'cards', t('复习'), t('开始复习'), t('退出复习'), 'play', null],
    ['toggle-reading', 'reading', t('待办'), t('进入待办'), t('退出待办'), 'book-open', 'toggleReading'],
  ] as const) {
    const button = element(id),
      opensZone = mode === 'cards' && opensReviewZone,
      active = !opensZone && study?.mode === mode;
    const action = opensZone ? t('进入复习区') : active ? exit : start;
    const title = active && study.folderId ? action + ' · ' + study.folderTitle : mode === 'cards' ? action : label;
    if (opensZone) button.removeAttribute('aria-pressed');
    else button.setAttribute('aria-pressed', String(active));
    button.setAttribute('aria-label', action);
    button.title = command ? shortcutTitle(title, command) : title;
    button.classList.toggle('is-active', active);
    setIcon(button, opensZone ? 'graduation-cap' : active ? 'square' : graphic);
  }
}

export function renderStudyCounts(study: StudySnapshot | null, answerShown: boolean): void {
  const host = element('study-counts');
  host.replaceChildren();
  host.removeAttribute('aria-label');
  if (!study || (study.item?.kind === 'fsrs' && answerShown)) return;
  const counts = study.counts;
  if (study.mode === 'reading') {
    host.textContent = t('待处理 {0}', counts.readingDue);
    host.setAttribute(
      'aria-label',
      study.folderId
        ? t('「{0}」待处理 {1}', study.folderTitle, counts.readingDue)
        : t('全部文件夹待处理 {0}', counts.readingDue),
    );
    return;
  }
  const scope = study.folderId ? '「' + study.folderTitle + '」' : t('全部牌组');
  host.setAttribute(
    'aria-label',
    t('{0}新卡 {1}，学习中 {2}，到期复习 {3}', scope, counts.new, counts.learning, counts.review),
  );
  for (const key of ['new', 'learning', 'review'] as const) {
    if (key !== 'new') {
      const plus = document.createElement('span');
      plus.textContent = ' + ';
      plus.className = 'study-count-plus';
      host.append(plus);
    }
    const number = document.createElement('span');
    number.className = 'count-' + key;
    number.textContent = String(counts[key]);
    number.classList.toggle('is-current', study.item?.kind === 'fsrs' && study.item.state === key);
    host.append(number);
  }
}

export function renderStudyBar(state: StudyControlsState, actions: StudyControlsActions): void {
  const { study, current, pinnedReturnCardId, answerShown, busy, editing, canUndo, highlights } = state;
  const item = study?.item;
  const returnCardId = !study && pinnedReturnCardId !== current?.id ? pinnedReturnCardId : null;
  element('study-controls').hidden = !study && !current && !returnCardId;
  const filters = element('highlight-controls');
  const hasCard = !!current && current.kind !== 'folder';
  filters.hidden = !hasCard;
  element('card-tags').hidden = !hasCard;
  const systemZone = Boolean(state.systemZone) || document.body.dataset.zone === 'system';
  for (const button of filters.querySelectorAll<HTMLButtonElement>('button')) {
    const key = button.dataset.highlight as 'all' | HighlightKey;
    if (key === 'all') {
      button.title = actions.shortcutTitle(t('全部高亮开关'), 'toggleHighlightAll');
      button.hidden = false;
    } else {
      button.hidden = !isHighlightControlVisible(systemZone, key);
      if (key === 'readingPoint') button.title = actions.shortcutTitle(t('阅读点高亮'), 'toggleHighlightReadingPoint');
    }
    button.setAttribute('aria-pressed', String(isHighlightToggleActive(highlights, systemZone, key)));
  }
  document.body.classList.toggle('study-cards-mode', study?.mode === 'cards');
  document.body.classList.toggle('study-reading-mode', study?.mode === 'reading');
  const buttons = element('study-buttons');
  buttons.replaceChildren();
  element('study-more').hidden = !study;
  element<HTMLButtonElement>('study-bury').disabled = !item || item.id !== current?.id || busy || editing;

  element<HTMLButtonElement>('study-bury').textContent = t(item?.kind === 'reading' ? '待办搁置' : '记忆搁置');
  const priority = element<HTMLButtonElement>('study-priority');
  priority.hidden = item?.kind !== 'reading';
  if (item?.kind === 'reading') {
    priority.textContent = t('优先级 {0}', item.priority);
    priority.title = item.ascendingTodoPriority
      ? t('待办优先度（10 最高，0 未设置）')
      : t('设置当前材料的优先级（1 高 / 9 低 / 0 绝对优先）');
  }
  const edit = element<HTMLButtonElement>('study-edit');
  edit.hidden = item?.kind !== 'fsrs' || item.id !== current?.id;
  edit.textContent = editing ? t('完成编辑') : t('编辑');
  edit.disabled = busy;
  const pause = document.getElementById('study-pause') as HTMLButtonElement | null;
  if (pause) {
    pause.hidden = item?.kind !== 'fsrs';
    pause.disabled = busy;
  }
  element<HTMLButtonElement>('study-undo').disabled = busy || !canUndo;
  renderStudyCounts(study, answerShown);
  if (study)
    element('study-status-text').textContent = t(
      '{0} · {1} · 本次已处理 {2}',
      study.folderTitle,
      t(item ? (item.kind === 'fsrs' ? '检测卡' : '材料') : '当前已完成'),
      study.completed,
    );

  function addChoice(
    label: string,
    run: () => void,
    style = '',
    command?: CommandId,
    dueAt?: number,
    days?: number,
  ): HTMLButtonElement {
    const choice = document.createElement('div');
    choice.className = 'study-choice';
    if (dueAt !== undefined) {
      const interval = document.createElement('small');
      interval.className = 'study-interval';
      interval.textContent = intervalText(dueAt, days);
      choice.append(interval);
    }
    const button = document.createElement('button');
    button.className = 'study-action ' + style;
    button.disabled = busy || editing;
    const text = document.createElement('span');
    text.textContent = label;
    button.append(text);
    if (command) button.title = actions.shortcutTitle(label, command);
    button.onclick = run;
    choice.append(button);
    buttons.append(choice);
    return button;
  }

  if (!study) {
    if (returnCardId) {
      addChoice(t('返回该卡片'), () => actions.returnToPinnedCard(returnCardId), 'primary').id = 'return-pinned-card';
      const clear = addChoice('×', actions.clearPinnedReturnCard);
      clear.id = 'clear-pinned-card';
      clear.setAttribute('aria-label', t('清除返回卡片'));
      clear.title = t('清除返回卡片');
    }
    return;
  }
  if (!item) {
    const check = addChoice(t('检查到期卡片'), actions.refresh);
    if (study.nextDueAt && study.nextDueAt > Date.now())
      check.title = t('下次到期：{0}', new Date(study.nextDueAt).toLocaleString(getLocale()));
    return;
  }
  if (item.id !== current?.id) {
    addChoice(t('返回当前复习卡片'), () => actions.returnToCard(item.id), 'primary');
    return;
  }
  if (item.kind === 'reading') {
    const days = (dueAt?: number) =>
      dueAt === undefined ? undefined : Math.max(1, Math.round((dueAt - Date.now()) / 86400000));
    addChoice(
      t('读完'),
      () => actions.grade({ action: 'read' }),
      'grade-good',
      'readDone',
      item.pushPreview?.read,
      item.pushPreview?.readDays ?? days(item.pushPreview?.read),
    );
    addChoice(
      t('稍后'),
      () => actions.grade({ action: 'later' }),
      '',
      'readLater',
      item.pushPreview?.later,
      item.pushPreview?.laterDays ?? days(item.pushPreview?.later),
    );
    addChoice(t('置于末尾'), () => actions.grade({ action: 'soon' }), '', 'readSoon');
    addChoice(t('完成'), () => actions.grade({ action: 'dismiss' }), '', 'readDismiss');
    if (item.isTest && !item.dismissed)
      addChoice(t('加入复习'), () => actions.enroll(item.id), '', 'enrollCard').dataset.enrollCard = item.id;
    return;
  }
  if (!answerShown) {
    addChoice(t('显示答案'), actions.revealAnswer, 'primary', 'showAnswer');
    return;
  }
  for (const [rating, label, style, command] of [
    [1, t('重来'), 'grade-again', 'again'],
    [2, t('困难'), 'grade-hard', 'hard'],
    [3, t('良好'), 'grade-good', 'good'],
    [4, t('简单'), 'grade-easy', 'easy'],
  ] as const) {
    if (!actions.ratingAvailable(rating)) continue;
    const preview = item.preview.find(result => result.rating === rating);
    addChoice(label, () => actions.grade({ rating }), style, command, preview?.dueAt, preview?.days);
  }
}
