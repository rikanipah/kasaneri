/** 独立统计窗口轻量启动器：跳过主工作区重型控件，并行拉取配置与统计数据。 */
import { t } from '../../core/i18n';
import type { ActionName, BridgeRequest, StudyRequest } from '../../core/model';
import type { Configuration } from '../preferences';
import { setIcon } from '../primitives';
import { StatisticsDialog } from '../statistics';
import type { WindowFlags } from './card-window';
import { localizeMarkup } from './localize-markup';
import { applyCustomCss } from './workspace-chrome';

export function bootSoloStatsWindow(flags: WindowFlags): void {
  const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const request: BridgeRequest = window.reading.request.bind(window.reading);
  const studyRequest: StudyRequest = request;

  localizeMarkup();
  document.body.classList.add('solo-stats');

  // 标题放入 #topbar 左上角，不修改 document.title，保留主进程按 IR-stats 单实例复用窗口的匹配逻辑。
  const title = document.createElement('div');
  title.id = 'solo-stats-title';
  title.textContent = t('统计');
  $('topbar')?.prepend(title);

  setIcon($('minimize'), 'minus');
  setIcon($('maximize'), 'maximize-2');
  setIcon($('close'), 'x');
  for (const button of document.querySelectorAll<HTMLElement>('button,summary')) button.tabIndex = -1;
  $('minimize').onclick = () => window.reading.windowAction('minimize');
  if (window.reading.platform === 'linux') $('minimize').hidden = true;
  $('maximize').onclick = () => window.reading.windowAction('maximize');
  $('close').onclick = () => window.reading.windowAction('close');

  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const message = (text: string): void => {
    const notice = $('notice');
    if (!notice) return;
    notice.textContent = text;
    notice.hidden = !text;
    if (noticeTimer) clearTimeout(noticeTimer);
    if (text) {
      noticeTimer = setTimeout(() => {
        notice.hidden = true;
        notice.textContent = '';
      }, 3500);
    }
  };
  window.reading.onStorageError(message);
  window.addEventListener('error', event => message(event.message));
  window.addEventListener('unhandledrejection', event => message(String(event.reason?.message || event.reason)));

  window.reading.onCloseRequested(() => window.reading.confirmClose());
  window.reading.onSwitchSave(async () => true);
  window.reading.onCardMoveSave(async () => true);

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    const active = document.activeElement;
    if (
      active instanceof HTMLInputElement ||
      active instanceof HTMLSelectElement ||
      active instanceof HTMLTextAreaElement
    )
      return;
    window.reading.closeCardWindow();
  });

  const applyConfig = (config: Configuration): void => {
    const { fontFamily, letterSpacing, fontSize, customCss } = config.settings;
    const style = document.documentElement.style;
    if (fontFamily) style.setProperty('--reading-font', '"' + CSS.escape(fontFamily) + '", var(--font-text)');
    else style.removeProperty('--reading-font');
    if (letterSpacing) style.setProperty('--reading-spacing', letterSpacing + 'px');
    else style.removeProperty('--reading-spacing');
    if (fontSize) style.setProperty('--text-size', Math.max(10, Math.min(48, fontSize)) + 'px');
    applyCustomCss(customCss);
  };

  const host = $('workspace');
  host.replaceChildren();
  const statsView = new StatisticsDialog(
    <T = unknown>(action: string, payload?: unknown) => request(action as ActionName, payload) as Promise<T>,
    () => {},
    host,
  );
  const configTask = studyRequest('configGet')
    .then(applyConfig)
    .catch(error => message(String(error?.message || error)));
  const statsTask = (
    flags.statsTab === 'reading'
      ? statsView.openReading(flags.statsFolderId ?? undefined)
      : statsView.openOverview(flags.statsFolderId ?? undefined)
  ).catch(error => message(String(error?.message || error)));

  void Promise.all([configTask, statsTask]).finally(() => {
    performance.mark('reading-ready');
  });
}
