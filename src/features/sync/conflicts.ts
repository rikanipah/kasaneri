/** 渲染设置冲突列表并提交逐项选择。 */
import { getLocale, t } from '../../core/i18n';
import { preferenceHint } from '../../ui/preference-hint';
import type { SettingsConflict } from '../../core/model';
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

function formatChoice(item: SettingsConflict, value: unknown) {
  if (!item.deckTitle) return formatSyncedSettingValue(value);
  const entries = Object.entries(value ?? {});
  if (!entries.length) return t('恢复继承');
  return entries
    .map(([key, field]) => t('{0} · {1}', t(SYNC_SETTING_LABELS[key] || key), formatSyncedSettingValue(field)))
    .join(' / ');
}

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
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item.key, (counts.get(item.key) ?? 0) + 1);
    fragment.append(preferenceHint(t('同一设置有不同修改。请选择要保留的值，牌组覆盖按整组选取。')));
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'sync-setting-conflict';
      row.dataset.settingKey = item.key;
      const header = document.createElement('div');
      header.className = 'sync-setting-conflict-head';
      const title = document.createElement('strong');
      title.textContent = item.deckTitle
        ? t('牌组覆盖 · {0}（{1}）', item.deckTitle, item.local.key.slice('deckOverrides:'.length))
        : t(SYNC_SETTING_LABELS[item.key] || item.key);
      const meta = document.createElement('span');
      meta.className = 'preference-hint';
      const peers = counts.get(item.key) ?? 1;
      meta.textContent = [
        item.peer ? t('来自 {0}', item.peer) : '',
        peers > 1 ? t('本项有 {0} 个对端版本。选择后将对所有版本采用所选值。', peers) : '',
      ]
        .filter(Boolean)
        .join(' · ');
      header.append(title, meta);
      const values = document.createElement('div');
      values.className = 'sync-setting-compare';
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
          await deps.resolve(item.choiceKey ?? item.key, choice);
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

      const makePane = (
        sideLabel: string,
        valueText: string,
        updatedAt: number,
        btn: HTMLButtonElement,
        diffCls: string,
      ) => {
        const pane = document.createElement('div');
        pane.className = 'sync-setting-pane';
        const top = document.createElement('div');
        top.className = 'sync-setting-pane-head';
        const lbl = document.createElement('span');
        lbl.textContent = sideLabel;
        const ts = document.createElement('small');
        ts.textContent = updatedAt > 1 ? new Date(updatedAt).toLocaleString(getLocale()) : '';
        top.append(lbl, ts);
        const val = document.createElement('div');
        val.className = `sync-setting-value ${diffCls}`;
        val.textContent = valueText;
        const foot = document.createElement('div');
        foot.className = 'sync-setting-pane-foot';
        foot.append(btn);
        pane.append(top, val, foot);
        return pane;
      };
      values.append(
        makePane(t('本机'), formatChoice(item, item.local.value), item.local.updatedAt, keepLocal, 'is-local-diff'),
        makePane(
          item.peer ? t('对端 · {0}', item.peer) : t('对端'),
          formatChoice(item, item.remote.value),
          item.remote.updatedAt,
          useRemote,
          'is-remote-diff',
        ),
      );
      row.append(header, values);
      fragment.append(row);
    }
    host.replaceChildren(fragment);
  };

  return { section: card, render };
}
