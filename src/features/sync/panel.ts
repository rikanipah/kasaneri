/** 渲染重做后的同步界面：状态总览、按库选择同步、连接与对端设备、冲突与可折叠诊断。 */
import { errorText } from '../../core/errors';
import { t } from '../../core/i18n';
import type { LibraryRegistry } from '../../core/model';
import { preferenceHint } from '../../ui/preference-hint';
import { createConflictManager } from './conflict-manager';
import { createConflictList } from './conflicts';
import { renderSyncStatus } from './panel-diagnostics';
import { renderSyncPeers } from './panel-peers';
import type { SyncDraft, SyncPanelState, SyncStatus } from './panel-state';
export type SyncPanelDeps = {
  hint: (text: string) => void;
  section: (name: string) => HTMLElement;
  rerender: () => void;
  openConflicts: (nodeId?: string) => void;
  reloadDraft: (isActive: () => boolean) => Promise<void>;
};
export function renderSync(host: HTMLElement, state: SyncPanelState, deps: SyncPanelDeps): void {
  const initialSync = state.status;
  if (!initialSync) {
    deps.hint(t('读取同步设置失败，点击「同步」重试。'));
    return;
  }
  const { section, hint } = deps;

  let enableInput: HTMLInputElement | null = null;
  let activeLibraryName = '';

  const ago = (time: number) => {
    if (!time) return '—';
    const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
    if (seconds < 60) return t('{0} 秒前', seconds);
    if (seconds < 3600) return t('{0} 分钟前', Math.round(seconds / 60));
    return t('{0} 小时前', Math.round(seconds / 3600));
  };

  // 1. 顶部状态总览卡片（Hero）
  const hero = document.createElement('div');
  hero.className = 'sync-hero';
  const heroMain = document.createElement('div');
  heroMain.className = 'sync-hero-main';
  const heroBadge = document.createElement('div');
  heroBadge.className = 'sync-hero-badge';
  const heroDot = document.createElement('span');
  heroDot.className = 'sync-hero-dot';
  const heroTitle = document.createElement('strong');
  heroTitle.className = 'sync-hero-title';
  const heroLibPill = document.createElement('span');
  heroLibPill.className = 'sync-hero-pill';
  heroBadge.append(heroDot, heroTitle, heroLibPill);
  const heroMeta = document.createElement('div');
  heroMeta.className = 'sync-hero-meta';
  heroMain.append(heroBadge, heroMeta);

  const heroActions = document.createElement('div');
  heroActions.className = 'sync-hero-actions';
  const syncNowButton = document.createElement('button');
  syncNowButton.type = 'button';
  syncNowButton.className = 'primary';
  syncNowButton.textContent = t('立即同步');
  const fullSyncButton = document.createElement('button');
  fullSyncButton.type = 'button';
  fullSyncButton.textContent = t('全量同步内容');
  heroActions.append(syncNowButton, fullSyncButton);
  hero.append(heroMain, heroActions);
  host.append(hero);

  const fullSyncHint = preferenceHint('');
  fullSyncHint.hidden = true;
  host.append(fullSyncHint);

  const fullSyncConfirm = document.createElement('div');
  fullSyncConfirm.className = 'sync-confirm';
  fullSyncConfirm.hidden = true;
  const fullSyncConfirmText = document.createElement('span');
  fullSyncConfirmText.textContent = t('会扫描本机全部卡片、为缺失的卡片补建内容版本，然后立刻同步一轮。');
  const fullSyncOk = document.createElement('button');
  fullSyncOk.type = 'button';
  fullSyncOk.className = 'primary';
  fullSyncOk.textContent = t('确定');
  const fullSyncCancel = document.createElement('button');
  fullSyncCancel.type = 'button';
  fullSyncCancel.textContent = t('取消');
  fullSyncConfirm.append(fullSyncConfirmText, fullSyncOk, fullSyncCancel);
  host.append(fullSyncConfirm);

  // 2. 冲突管理（仅在有冲突时展示）
  const status = document.createElement('div');
  status.className = 'sync-status';
  const isActive = () => hero.isConnected && Boolean(hero.closest('dialog')?.open);
  let version = 0;
  let pendingUpdates = 0;
  let refreshing = false;
  const update = async <T>(action: (isCurrent: () => boolean) => Promise<T>): Promise<T> => {
    const currentVersion = ++version;
    pendingUpdates++;
    try {
      return await action(() => isActive() && currentVersion === version);
    } finally {
      pendingUpdates--;
    }
  };

  const conflictList = createConflictList({
    section,
    state,
    resolve: (key, choice) =>
      update(async isCurrent => {
        fullSyncHint.hidden = true;
        try {
          await window.reading.syncResolveSettingsConflict(key, choice);
        } catch (error) {
          const fresh = await window.reading.syncSettingsConflicts();
          if (isCurrent()) {
            conflictList.render(fresh);
            fullSyncHint.textContent = errorText(error);
            fullSyncHint.hidden = false;
          }
          return;
        }
        await deps.reloadDraft(isActive);
        if (!isCurrent()) return;
        const [nextState, nextConflicts] = await Promise.all([
          window.reading.syncStatus(),
          window.reading.syncSettingsConflicts(),
        ]);
        if (isCurrent()) {
          renderStatus(nextState);
          conflictList.render(nextConflicts);
        }
      }),
  });
  conflictList.render(state.conflicts);

  const conflictManager = createConflictManager({
    section,
    openConflicts: nodeId => deps.openConflicts(nodeId),
    retryPending: async () => {
      const next = await window.reading.syncNow();
      if (isActive()) renderStatus(next);
    },
    fullSync: async () => {
      const next = await window.reading.syncFullContent();
      if (isActive()) renderStatus(next);
    },
  });

  // 3. 按库选择同步（多库独立勾选）
  const librarySection = section(t('同步的资料库'));
  const libraryHint = preferenceHint(t('勾选需要参与多端同步的资料库；未勾选的库仅保存在本机，不会参与同步。'));
  const libraryList = document.createElement('div');
  libraryList.className = 'sync-library-list';
  librarySection.append(libraryHint, libraryList);

  const renderLibraries = (registry: LibraryRegistry): void => {
    const active = registry.libraries.find(item => item.id === registry.activeId) ?? registry.libraries[0];
    activeLibraryName = active?.name || '';
    heroLibPill.textContent = activeLibraryName ? t('当前库：{0}', activeLibraryName) : '';
    heroLibPill.hidden = !activeLibraryName;

    libraryList.replaceChildren();
    for (const entry of registry.libraries) {
      const row = document.createElement('label');
      row.className = 'sync-library-row' + (entry.id === registry.activeId ? ' is-current' : '');
      const check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = entry.syncEnabled !== false;
      const info = document.createElement('span');
      info.className = 'sync-library-info';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'sync-library-name';
      nameSpan.textContent = entry.name;
      info.append(nameSpan);
      if (entry.id === registry.activeId) {
        const tag = document.createElement('span');
        tag.className = 'sync-library-badge';
        tag.textContent = t('当前库');
        info.append(tag);
      }
      if (entry.path) {
        const pathSpan = document.createElement('span');
        pathSpan.className = 'sync-library-path';
        pathSpan.textContent = entry.path;
        info.append(pathSpan);
      }
      check.onchange = async () => {
        check.disabled = true;
        try {
          const res = await window.reading.librariesSetSync(entry.id, check.checked);
          if (!isActive()) return;
          renderLibraries(res.registry);
          if (entry.id === res.registry.activeId) {
            const nextState = await window.reading.syncStatus();
            if (isActive()) renderStatus(nextState);
          }
        } catch (reason) {
          check.checked = !check.checked;
          fullSyncHint.hidden = false;
          fullSyncHint.textContent = errorText(reason);
        } finally {
          check.disabled = false;
        }
      };
      row.append(check, info);
      libraryList.append(row);
    }
  };

  void window.reading
    .librariesList()
    .then(reg => {
      if (isActive()) renderLibraries(reg);
    })
    .catch(() => {});

  // 4. 诊断区渲染（填入可折叠面板 + 更新 Hero）
  const diagnostics = document.createElement('details');
  diagnostics.className = 'sync-diagnostics';
  const diagSummary = document.createElement('summary');
  diagSummary.textContent = t('连接详情与同步日志');
  diagnostics.append(diagSummary, status);

  const renderStatus = (next: SyncStatus): void => {
    renderSyncStatus(
      {
        state,
        heroDot,
        heroTitle,
        heroMeta,
        syncNowButton,
        fullSyncButton,
        status,
        getEnableInput: () => enableInput,
        renderPending: items => conflictManager.renderPending(items),
        ago,
      },
      next,
    );
  };

  const refresh = async () => {
    if (refreshing || pendingUpdates) return;
    refreshing = true;
    const currentVersion = version;
    try {
      const [nextState, nextConflicts] = await Promise.allSettled([
        window.reading.syncStatus(),
        window.reading.syncSettingsConflicts(),
      ]);
      if (!isActive() || currentVersion !== version) return;
      if (nextState.status === 'fulfilled' && nextConflicts.status === 'fulfilled') {
        void conflictManager.refreshClearRatings();
        renderStatus(nextState.value);
        conflictList.render(nextConflicts.value);
      }
    } finally {
      refreshing = false;
    }
  };
  const timer = setInterval(() => {
    if (!isActive()) {
      clearInterval(timer);
      return;
    }
    void refresh();
  }, 3000);

  const apply = async (
    changes: Partial<SyncDraft> & { passphrase?: string; name?: string } = {},
  ): Promise<boolean | undefined> =>
    update(async () => {
      try {
        const next = await window.reading.syncConfigure({ ...state.draft, ...changes });
        if (!isActive()) return true;
        state.draft = next.config;
        state.hasPassphrase = Boolean(next.hasPassphrase);
        state.name = next.deviceName || '';
        renderKeyStatus();
        renderStatus(next);
        renderAddresses(next);
        return true;
      } catch (reason) {
        fullSyncHint.hidden = false;
        fullSyncHint.textContent = errorText(reason);
      }
    });

  syncNowButton.onclick = () =>
    void update(async isCurrent => {
      syncNowButton.disabled = true;
      fullSyncHint.hidden = false;
      fullSyncHint.textContent = t('正在同步…');
      try {
        const next = await window.reading.syncNow();
        if (isCurrent()) renderStatus(next);
        fullSyncHint.textContent = t('已完成一轮同步。');
      } catch (reason) {
        fullSyncHint.textContent = errorText(reason);
      } finally {
        if (isCurrent()) syncNowButton.disabled = false;
      }
    });

  const runFullSync = () =>
    update(async isCurrent => {
      fullSyncButton.disabled = true;
      fullSyncHint.hidden = false;
      fullSyncHint.textContent = t('正在扫描并同步全部卡片内容…');
      try {
        const next = await window.reading.syncFullContent();
        if (isCurrent()) renderStatus(next);
        const captured = next.prepared?.captured ?? 0;
        fullSyncHint.textContent = captured
          ? t('已补建 {0} 张卡片的内容版本并完成一轮同步。', captured)
          : t('全部卡片内容均已有版本记录，已完成一轮同步。');
      } catch (reason) {
        fullSyncHint.textContent = errorText(reason);
      } finally {
        fullSyncButton.disabled = false;
      }
    });
  fullSyncButton.onclick = () => {
    fullSyncConfirm.hidden = false;
    fullSyncButton.disabled = true;
  };
  fullSyncCancel.onclick = () => {
    fullSyncConfirm.hidden = true;
    fullSyncButton.disabled = false;
  };
  fullSyncOk.onclick = () => {
    fullSyncConfirm.hidden = true;
    void runFullSync();
  };

  // 5. 连接配置
  const connection = section(t('连接设置'));
  const enableRow = document.createElement('label');
  enableRow.className = 'setting-row';
  const enableText = document.createElement('span');
  enableText.textContent = t('启用同步');
  const enable = document.createElement('input');
  enable.type = 'checkbox';
  enable.checked = state.status?.config.enabled ?? state.draft.startEnabled;
  enable.onchange = async () => {
    enable.disabled = true;
    try {
      const ok = await apply({ enabled: enable.checked, startEnabled: enable.checked });
      if (!ok) enable.checked = state.draft.startEnabled;
    } finally {
      enable.disabled = false;
    }
  };
  enableRow.append(enableText, enable);
  enableInput = enable;
  connection.append(enableRow);

  const portRow = document.createElement('label');
  portRow.className = 'setting-row';
  const portText = document.createElement('span');
  portText.textContent = t('监听端口');
  const port = document.createElement('input');
  port.type = 'number';
  port.value = String(state.draft.port);
  port.setAttribute('aria-label', t('监听端口'));
  port.onchange = () => {
    state.draft.port = Math.max(1024, Math.min(65535, Math.floor(Number(port.value) || 38641)));
    port.value = String(state.draft.port);
    void apply();
  };
  portRow.append(portText, port);
  connection.append(portRow);

  const keyRow = document.createElement('div');
  keyRow.className = 'setting-row';
  const keyText = document.createElement('label');
  keyText.textContent = t('同步口令');
  keyText.htmlFor = 'sync-passphrase';
  const key = document.createElement('input');
  key.type = 'password';
  key.id = 'sync-passphrase';
  key.onchange = () => {
    const passphrase = key.value;
    if (passphrase) {
      key.value = '';
      void apply({ passphrase });
    }
  };
  const clearKey = document.createElement('button');
  clearKey.type = 'button';
  clearKey.textContent = t('清除口令');
  clearKey.onclick = () => void apply({ passphrase: '' });
  const renderKeyStatus = (): void => {
    key.placeholder = state.hasPassphrase ? t('已保存，输入可更换') : t('两端填写相同口令');
    clearKey.hidden = !state.hasPassphrase;
  };
  renderKeyStatus();
  const keyControls = document.createElement('span');
  keyControls.className = 'sync-key-controls';
  keyControls.append(key, clearKey);
  keyRow.append(keyText, keyControls);
  connection.append(keyRow);

  const nameRow = document.createElement('label');
  nameRow.className = 'setting-row';
  const nameText = document.createElement('span');
  nameText.textContent = t('本机设备名');
  const deviceNameInput = document.createElement('input');
  deviceNameInput.type = 'text';
  deviceNameInput.placeholder = t('例如：台式机');
  deviceNameInput.value = state.name || '';
  deviceNameInput.setAttribute('aria-label', t('本机设备名'));
  deviceNameInput.onchange = () => void apply({ name: deviceNameInput.value.trim() });
  nameRow.append(nameText, deviceNameInput);
  connection.append(nameRow);

  const addressBox = document.createElement('div');
  addressBox.className = 'sync-address-box';
  const addressTitle = document.createElement('p');
  addressTitle.className = 'preference-hint';
  addressTitle.textContent = t('本机地址（把其中一条填到另一台机器的「对端」里）：');
  const addressList = document.createElement('div');
  addressList.className = 'sync-addresses';
  addressBox.append(addressTitle, addressList);
  connection.append(addressBox);

  const renderAddresses = (next: SyncStatus): void => {
    const addresses: Array<{ address: string; kind: string }> = next.addresses || [];
    const listenPort = next.port || next.config.port;
    const rows = addresses.map(item => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'sync-address';
      const address = item.address + ':' + listenPort;
      row.textContent = address + '（' + item.kind + '）';
      row.title = t('点击复制');
      row.onclick = () => {
        void navigator.clipboard.writeText(address);
        row.textContent = t('已复制 {0}', address);
      };
      return row;
    });
    addressList.replaceChildren(...(rows.length ? rows : [preferenceHint(t('没有检测到可用网卡地址。'))]));
  };
  renderAddresses(initialSync);

  // 6. 对端设备管理
  const peers = section(t('对端设备'));
  renderSyncPeers(peers, state, async () => Boolean(await apply()), isActive, deps.rerender);

  // 7. 底部可折叠诊断详情
  host.append(diagnostics);
  renderStatus(initialSync);
  if ((initialSync.status.failures?.total ?? 0) > 0) diagnostics.open = true;

  hint(t('使用可信局域网或 Tailscale 连接，两端填写相同口令并互相添加对端地址。开启后每 60 秒静默同步。'));
}
