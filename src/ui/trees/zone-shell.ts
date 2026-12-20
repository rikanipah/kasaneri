/** 三区功能栏裁剪、右侧「返回待办区」与跨窗聚焦装配。 */
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID, type ZoneKind } from '../../core/model';
import type { CommandId } from '../../core/settings';
import { mountRailOrder } from '../rail-order';
import { setIcon } from '../primitives';
import { renderStudyToggles } from '../primitives';

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export type ZoneShellDeps = {
  flags: {
    mode: 'main' | 'review' | 'system' | 'card' | 'browser' | 'add' | 'stats' | 'graph';
    zone: ZoneKind | null;
  };
  services: {
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    shortcutTitle: (label: string, command: CommandId) => string;
  };
  state: {
    focusedFolder: () => string | undefined;
    activeReviewDeck: () => string | undefined;
    focusedCard: () => string | null;
  };
  actions: {
    openDiary: () => Promise<void>;
    toggleDirectory: () => void;
    toggleReviewSession: () => Promise<void>;
    toggleReadingSession: () => Promise<void>;
    openStatistics: (folderId?: string) => Promise<void>;
    openTrash: () => Promise<void>;
    openPreferences: (tab: 'settings' | 'shortcuts') => Promise<void>;
  };
};

export function applyDirectoryButton(zone: ZoneKind | null, collapsed: boolean): void {
  const button = element('toggle-directory');
  button.setAttribute('aria-expanded', String(!collapsed));
  button.title = zone === 'review' ? t('复习树') : zone === 'system' ? t('体系树') : t('待办树');
  button.setAttribute(
    'aria-label',
    zone === 'review'
      ? collapsed
        ? t('展开复习树')
        : t('收起复习树')
      : zone === 'system'
        ? collapsed
          ? t('展开体系树')
          : t('收起体系树')
        : collapsed
          ? t('展开待办树')
          : t('收起待办树'),
  );
  setIcon(button, collapsed ? 'panel-right-open' : 'panel-right-close');
}

export function mountZoneShell(deps: ZoneShellDeps): void {
  const { mode, zone } = deps.flags;
  const { services, state, actions } = deps;
  if (mode === 'main' || mode === 'review' || mode === 'system') mountRailOrder(mode);
  const diary = element('open-diary');
  diary.hidden = mode !== 'main';
  if (mode === 'main') diary.onclick = () => void actions.openDiary();
  const returnTodo = element('return-todo');
  const reviewToggle = element('toggle-review');
  const readingToggle = element('toggle-reading');
  const systemButton = element('open-system');
  const newWindowButton = element('new-window');
  const addCardButton = element('open-add-card');
  const graphButton = element('open-graph');
  const statisticsButton = element('open-statistics');

  returnTodo.hidden = zone === null;
  reviewToggle.hidden = mode === 'system';
  readingToggle.hidden = mode !== 'main';
  systemButton.hidden = mode !== 'main';
  newWindowButton.hidden = mode !== 'main';
  addCardButton.hidden = mode !== 'review';
  graphButton.hidden = mode !== 'system';
  statisticsButton.hidden = mode === 'system';

  renderStudyToggles(null, services.shortcutTitle, mode === 'main');

  const focusTodo = () =>
    void services.enqueue(async () => {
      await services.save();
      await window.reading.focusTodoCard(state.focusedCard());
    });
  returnTodo.onclick = focusTodo;

  if (mode === 'main') {
    reviewToggle.onclick = () =>
      void services.enqueue(async () => {
        await services.save();
        await window.reading.openReviewWindow(state.focusedCard());
      });
  } else if (mode === 'review') {
    reviewToggle.onclick = () => void services.enqueue(actions.toggleReviewSession);
  }
  readingToggle.onclick = () => void services.enqueue(actions.toggleReadingSession);
  if (mode === 'review') document.title = t('复习区');
  else if (mode === 'system') document.title = t('体系区');

  systemButton.onclick = () =>
    void services.enqueue(async () => {
      await services.save();
      await window.reading.openSystemWindow(state.focusedCard());
    });
  element('toggle-directory').onclick = actions.toggleDirectory;
  element('open-browser').onclick = () =>
    void window.reading.openBrowserWindow(undefined, state.focusedCard(), zone ?? 'main').catch(() => {});
  newWindowButton.onclick = () => window.reading.windowAction('new');
  addCardButton.onclick = () =>
    void window.reading.openAddCardWindow(state.activeReviewDeck() || DEFAULT_REVIEW_DECK_ID).catch(() => {});
  graphButton.onclick = () =>
    void window.reading
      .openGraphWindow({
        scope: 'global',
        centerId: state.focusedCard(),
      })
      .catch(() => {});
  statisticsButton.onclick = () =>
    void actions.openStatistics(mode === 'review' ? state.activeReviewDeck() : state.focusedFolder());
  element('open-trash').onclick = () => void actions.openTrash();
  element('open-settings').onclick = () => void actions.openPreferences('settings');
  element('open-shortcuts').onclick = () => void actions.openPreferences('shortcuts');
}
