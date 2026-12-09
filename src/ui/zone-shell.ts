/** 三区功能栏裁剪、右侧「返回待办区」与跨窗聚焦装配。 */
import { t } from '../core/i18n';
import { DEFAULT_REVIEW_DECK_ID, type ZoneKind } from '../core/model';
import type { CommandId } from '../core/settings';
import { setIcon } from './icons';
import { renderStudyToggles } from './study-controls';

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export type ZoneShellDeps = {
  mode: 'main' | 'review' | 'system' | 'card' | 'browser' | 'add' | 'stats' | 'graph';
  zone: ZoneKind | null;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  save: () => Promise<void>;
  shortcutTitle: (label: string, command: CommandId) => string;
  focusedFolder: () => string | undefined;
  activeReviewDeck: () => string | undefined;
  focusedCard: () => string | null;
  toggleDirectory: () => void;
  toggleReviewSession: () => Promise<void>;
  toggleReadingSession: () => Promise<void>;
  openStatistics: (folderId?: string) => Promise<void>;
  openTrash: () => Promise<void>;
  openPreferences: (tab: 'settings' | 'shortcuts') => Promise<void>;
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
  const { mode, zone } = deps;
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

  renderStudyToggles(null, deps.shortcutTitle, mode === 'main');

  const focusTodo = () =>
    void deps.enqueue(async () => {
      await deps.save();
      await window.reading.focusTodoCard(deps.focusedCard());
    });
  returnTodo.onclick = focusTodo;

  if (mode === 'main') {
    reviewToggle.onclick = () =>
      void deps.enqueue(async () => {
        await deps.save();
        await window.reading.openReviewWindow(deps.focusedCard());
      });
  } else if (mode === 'review') {
    reviewToggle.onclick = () => void deps.enqueue(deps.toggleReviewSession);
  }
  readingToggle.onclick = () => void deps.enqueue(deps.toggleReadingSession);
  if (mode === 'review') document.title = t('复习区');
  else if (mode === 'system') document.title = t('体系区');

  systemButton.onclick = () =>
    void deps.enqueue(async () => {
      await deps.save();
      await window.reading.openSystemWindow(deps.focusedCard());
    });
  element('toggle-directory').onclick = deps.toggleDirectory;
  element('open-browser').onclick = () =>
    void window.reading.openBrowserWindow(undefined, deps.focusedCard(), deps.zone ?? 'main').catch(() => {});
  newWindowButton.onclick = () => window.reading.windowAction('new');
  addCardButton.onclick = () =>
    void window.reading.openAddCardWindow(deps.activeReviewDeck() || DEFAULT_REVIEW_DECK_ID).catch(() => {});
  graphButton.onclick = () =>
    void window.reading
      .openGraphWindow({
        scope: 'global',
        centerId: deps.focusedCard(),
      })
      .catch(() => {});
  statisticsButton.onclick = () =>
    void deps.openStatistics(mode === 'review' ? deps.activeReviewDeck() : deps.focusedFolder());
  element('open-trash').onclick = () => void deps.openTrash();
  element('open-settings').onclick = () => void deps.openPreferences('settings');
  element('open-shortcuts').onclick = () => void deps.openPreferences('shortcuts');
}
