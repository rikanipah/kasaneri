/** 渲染设置冲突列表并提交逐项选择。 */
import { getLocale, t } from '../../core/i18n';
import { preferenceHint } from '../../ui/preference-kit';
import type { SettingsConflict } from '../../settings/sync';
import { formatSyncedSettingValue, SYNC_SETTING_LABELS } from './labels';
import type { SyncPanelState } from './panel-state';
import { errorText } from '../../core/errors';

export type ConflictListDeps = {
  section: (name: string) => HTMLElement;
  state: SyncPanelState;
  resolve: (key: SettingsConflict['key'], choice: 'local' | 'remote') => Promise<void>;
};

export type ConflictList = {
  section: HTMLElement | null;
  render(items: SettingsConflict[]): void;
};

export function createConflictList(deps: ConflictListDeps): ConflictList {
  const { state } = deps;
  const card = deps.section(t('设置冲突'));
  const host = document.createElement('div');
  host.className = 'sync-settings-conflicts';
  card.append(host);

  const render = (items: SettingsConflict[]): void => {
    state.conflicts = items;
    card.hidden = !items.length;
    if (!items.length) {
      host.replaceChildren();
      return;
    }
    const fragment = document.createDocumentFragment();
    fragment.append(
      preferenceHint(t('以下全局默认设置在两端同时被改成了不同值，请选择保留哪一端（选择后会同步给对端）：')),
    );
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'sync-setting-conflict';
      row.dataset.settingKey = item.key;
      const header = document.createElement('div');
      header.className = 'sync-setting-conflict-head';
      const title = document.createElement('strong');
      title.textContent = t(SYNC_SETTING_LABELS[item.key] || item.key);
      const meta = document.createElement('span');
      meta.className = 'preference-hint';
      meta.textContent = item.peer ? t('来自 {0}', item.peer) : '';
      header.append(title, meta);
      const values = document.createElement('div');
      values.className = 'sync-setting-conflict-values';
      const localLine = document.createElement('div');
      localLine.className = 'sync-setting-conflict-side';
      const localTime =
        item.local.updatedAt > 1 ? '（' + new Date(item.local.updatedAt).toLocaleString(getLocale()) + '）' : '';
      localLine.textContent = t('本机：{0}{1}', formatSyncedSettingValue(item.local.value), localTime);
      const remoteLine = document.createElement('div');
      remoteLine.className = 'sync-setting-conflict-side';
      const remoteTime =
        item.remote.updatedAt > 1 ? '（' + new Date(item.remote.updatedAt).toLocaleString(getLocale()) + '）' : '';
      remoteLine.textContent = t('对端：{0}{1}', formatSyncedSettingValue(item.remote.value), remoteTime);
      values.append(localLine, remoteLine);
      const actions = document.createElement('div');
      actions.className = 'sync-setting-conflict-actions';
      const keepLocal = document.createElement('button');
      keepLocal.type = 'button';
      keepLocal.textContent = t('保留本机');
      const useRemote = document.createElement('button');
      useRemote.type = 'button';
      useRemote.className = 'primary';
      useRemote.textContent = t('采用对端');
      const resolve = async (choice: 'local' | 'remote'): Promise<void> => {
        keepLocal.disabled = true;
        useRemote.disabled = true;
        try {
          await deps.resolve(item.key, choice);
        } catch (reason) {
          const error = preferenceHint(errorText(reason));
          error.classList.add('error');
          row.append(error);
          keepLocal.disabled = false;
          useRemote.disabled = false;
        }
      };
      keepLocal.onclick = () => void resolve('local');
      useRemote.onclick = () => void resolve('remote');
      actions.append(keepLocal, useRemote);
      row.append(header, values, actions);
      fragment.append(row);
    }
    host.replaceChildren(fragment);
  };

  return { section: card, render };
}
