/** 浏览顶栏搜索增强：12 条搜索历史、我的搜索收藏（☆）、清空与全选当前。 */
import { t } from '../../core/i18n';
import { icon } from '../primitives';

export const MAX_BROWSER_SEARCH_HISTORY = 12;

export function recordSearchHistory(history: ReadonlyArray<string>, raw: string): string[] {
  const query = raw.trim();
  if (!query) return [...history];
  const next = [query, ...history.filter(item => item !== query)];
  return next.slice(0, MAX_BROWSER_SEARCH_HISTORY);
}

export function toggleSavedSearch(saved: ReadonlyArray<string>, raw: string): { list: string[]; saved: boolean } {
  const query = raw.trim();
  if (!query) return { list: [...saved], saved: false };
  if (saved.includes(query)) return { list: saved.filter(item => item !== query), saved: false };
  return { list: [query, ...saved], saved: true };
}

export interface BrowserSearchBarHost {
  readonly query: HTMLInputElement;
  readonly saveBtn: HTMLButtonElement | null;
  readonly clearBtn: HTMLButtonElement | null;
  readonly historyBtn: HTMLButtonElement | null;
  readonly dropdown: HTMLElement | null;
  readonly selectAllBtn: HTMLButtonElement | null;
  onSearch(): void;
  onSelectAll(): void;
}

export interface BrowserSearchBarController {
  load(): Promise<void>;
  recordCurrent(): void;
  syncControls(): void;
  closeDropdown(): void;
}

export function mountBrowserSearchBar(host: BrowserSearchBarHost): BrowserSearchBarController {
  let history: string[] = [];
  let saved: string[] = [];

  const persistHistory = () =>
    void window.reading.request('settingSet', { key: 'browserSearchHistory', value: history }).catch(() => {});
  const persistSaved = () =>
    void window.reading.request('settingSet', { key: 'browserSavedSearches', value: saved }).catch(() => {});

  const syncControls = () => {
    const val = host.query.value.trim();
    if (host.clearBtn) host.clearBtn.hidden = !val;
    if (host.saveBtn) {
      const isSaved = Boolean(val && saved.includes(val));
      host.saveBtn.hidden = !val;
      host.saveBtn.classList.toggle('is-saved', isSaved);
      host.saveBtn.setAttribute('aria-pressed', String(isSaved));
      host.saveBtn.title = isSaved ? t('从我的搜索移除') : t('保存到我的搜索');
    }
  };

  const closeDropdown = () => {
    if (host.dropdown) host.dropdown.hidden = true;
  };

  const applyQuery = (q: string) => {
    host.query.value = q;
    syncControls();
    closeDropdown();
    recordCurrent();
    host.onSearch();
    host.query.focus();
  };

  const renderDropdown = () => {
    const panel = host.dropdown;
    if (!panel) return;
    panel.replaceChildren();
    const makeGroup = (title: string, items: string[], isSavedGroup: boolean) => {
      if (!items.length) return;
      const head = document.createElement('div');
      head.className = 'browser-search-group-head';
      head.textContent = title;
      panel.append(head);
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'browser-search-item';
        const pick = document.createElement('button');
        pick.type = 'button';
        pick.className = 'browser-search-pick';
        pick.textContent = item;
        pick.title = item;
        pick.onmousedown = e => e.preventDefault();
        pick.onclick = () => applyQuery(item);

        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'browser-search-item-act';
        action.onmousedown = e => e.preventDefault();
        if (isSavedGroup) {
          action.innerHTML = icon('x');
          action.title = t('从我的搜索移除');
          action.onclick = () => {
            saved = saved.filter(x => x !== item);
            persistSaved();
            syncControls();
            renderDropdown();
          };
        } else {
          const pinned = saved.includes(item);
          action.innerHTML = icon('star');
          action.classList.toggle('is-saved', pinned);
          action.title = pinned ? t('从我的搜索移除') : t('保存到我的搜索');
          action.onclick = () => {
            saved = toggleSavedSearch(saved, item).list;
            persistSaved();
            syncControls();
            renderDropdown();
          };
        }
        row.append(pick, action);
        panel.append(row);
      }
    };
    makeGroup(t('我的搜索'), saved, true);
    makeGroup(t('最近搜索'), history, false);
    if (!saved.length && !history.length) {
      const empty = document.createElement('div');
      empty.className = 'browser-search-empty';
      empty.textContent = t('暂无搜索历史与收藏');
      panel.append(empty);
    }
  };

  const recordCurrent = () => {
    const q = host.query.value.trim();
    if (!q) return;
    history = recordSearchHistory(history, q);
    persistHistory();
  };

  if (host.saveBtn) {
    host.saveBtn.innerHTML = icon('star');
    host.saveBtn.onclick = () => {
      const q = host.query.value.trim();
      if (!q) return;
      saved = toggleSavedSearch(saved, q).list;
      persistSaved();
      syncControls();
      if (host.dropdown && !host.dropdown.hidden) renderDropdown();
    };
  }
  if (host.clearBtn) {
    host.clearBtn.innerHTML = icon('x');
    host.clearBtn.title = t('清空搜索');
    host.clearBtn.onclick = () => {
      host.query.value = '';
      syncControls();
      closeDropdown();
      host.onSearch();
      host.query.focus();
    };
  }
  if (host.historyBtn) {
    host.historyBtn.innerHTML = icon('history');
    host.historyBtn.title = t('我的搜索与历史');
    host.historyBtn.onclick = event => {
      event.stopPropagation();
      if (!host.dropdown) return;
      const open = host.dropdown.hidden;
      if (open) renderDropdown();
      host.dropdown.hidden = !open;
    };
  }
  if (host.selectAllBtn) {
    host.selectAllBtn.onclick = () => host.onSelectAll();
  }

  host.query.addEventListener('input', syncControls);
  host.query.addEventListener('keydown', event => {
    if (event.key === 'Escape' && host.dropdown && !host.dropdown.hidden) {
      event.preventDefault();
      closeDropdown();
    } else if (event.key === 'ArrowDown' && host.dropdown?.hidden) {
      renderDropdown();
      host.dropdown.hidden = false;
    }
  });
  document.addEventListener('pointerdown', event => {
    const target = event.target as Node | null;
    if (!host.dropdown || host.dropdown.hidden || !target) return;
    if (host.dropdown.contains(target) || host.historyBtn?.contains(target) || host.query.contains(target)) return;
    closeDropdown();
  });

  syncControls();

  return {
    async load() {
      const [rawHist, rawSaved] = await Promise.all([
        window.reading.request<unknown>('settingGet', { key: 'browserSearchHistory' }).catch(() => null),
        window.reading.request<unknown>('settingGet', { key: 'browserSavedSearches' }).catch(() => null),
      ]);
      history = Array.isArray(rawHist)
        ? rawHist
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .slice(0, MAX_BROWSER_SEARCH_HISTORY)
        : [];
      saved = Array.isArray(rawSaved)
        ? rawSaved.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      syncControls();
    },
    recordCurrent,
    syncControls,
    closeDropdown,
  };
}
