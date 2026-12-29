/** 牌组按整组选择版本；旧协议的全局逐键条目沿用原处理入口。 */
import { getLocale, t } from '../../core/i18n';
import { REVIEW_KEYS } from '../../core/settings';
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

function deckComparison(item: SettingsConflict, side: 'local' | 'remote') {
  const fields = (value: unknown) => new Map(Object.entries(value ?? {}));
  const chosen = fields(item[side].value);
  const other = fields(item[side === 'local' ? 'remote' : 'local'].value);
  const rows = document.createElement('div');
  for (const key of REVIEW_KEYS) {
    const row = document.createElement('div');
    const different = JSON.stringify(chosen.get(key)) !== JSON.stringify(other.get(key));
    row.className = 'sync-setting-value' + (different ? ` is-${side}-diff` : '');
    const label = t(SYNC_SETTING_LABELS[key] || key);
    row.textContent = t(
      '{0} · {1}',
      label,
      chosen.has(key) ? formatSyncedSettingValue(chosen.get(key)) : t('继承上级'),
    );
    rows.append(row);
  }
  return rows;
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
    const decks = new Map<string, SettingsConflict[]>();
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item.key, (counts.get(item.key) ?? 0) + 1);
    fragment.append(preferenceHint(t('同一设置有不同修改。请选择要保留的值，牌组覆盖按整组选取。')));
    for (const item of items) {
      if (item.local.key?.startsWith('deckOverrides:')) {
        const group = decks.get(item.local.key) ?? [];
        group.push(item);
        decks.set(item.local.key, group);
      } else fragment.append(compare(item));
    }
    for (const [key, versions] of decks) {
      const section = document.createElement('div');
      section.className = 'sync-setting-conflict';
      const button = (label: string, action: () => void) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.onclick = action;
        return btn;
      };
      const name = versions[0].deckTitle || key.slice('deckOverrides:'.length);
      const title = button(`${t('牌组设置')} · ${name} (${versions.length})`, () => {
        const back = button(t('返回上一个界面'), () => section.replaceChildren(title));
        section.replaceChildren(
          back,
          ...versions.map((item, index) => {
            const source = item.peer || t('版本 {0}', index + 1);
            const at = item.remote.updatedAt > 1 ? new Date(item.remote.updatedAt).toLocaleString(getLocale()) : '—';
            return button(`${source} · ${at}`, () => {
              section.replaceChildren(
                button(t('返回版本列表'), () => title.click()),
                compare(item),
              );
            });
          }),
        );
      });
      section.append(title);
      fragment.append(section);
    }
    function compare(item: SettingsConflict) {
      const deck = item.local.key?.startsWith('deckOverrides:');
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
      keepLocal.textContent = deck ? t('保留原本设置') : t('保留本机');
      const useRemote = document.createElement('button');
      useRemote.type = 'button';
      useRemote.className = 'primary';
      useRemote.textContent = deck ? t('采用此版本') : t('采用对端');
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
        side: 'local' | 'remote',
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
        val.textContent = formatSyncedSettingValue(item[side].value, item.key);
        const foot = document.createElement('div');
        foot.className = 'sync-setting-pane-foot';
        foot.append(btn);
        pane.append(top, deck ? deckComparison(item, side) : val, foot);
        return pane;
      };
      values.append(
        makePane(t('本机'), 'local', item.local.updatedAt, keepLocal, 'is-local-diff'),
        makePane(
          item.peer ? t('对端 · {0}', item.peer) : t('对端'),
          'remote',
          item.remote.updatedAt,
          useRemote,
          'is-remote-diff',
        ),
      );
      row.append(header, values);
      return row;
    }
    host.replaceChildren(fragment);
  };

  return { section: card, render };
}
