/** 渲染重做后的同步界面：状态总览、按库选择同步、连接与对端设备、冲突与可折叠诊断。 */
import { hasPeerBuildMismatch } from '../../core/build-identity';
import { errorText } from '../../core/errors';
import { getLocale, t } from '../../core/i18n';
import type { LibraryRegistry } from '../../core/model';
import { preferenceHint } from '../../ui/preference-kit';
import { createConflictManager } from './conflict-manager';
import { createConflictList } from './conflicts';
import type { SyncDraft, SyncPanelState, SyncStatus } from './panel-state';

export type SyncPanelDeps = {
  hint: (text: string) => void;
  section: (name: string) => HTMLElement;
  rerender: () => void;
  openConflicts: (nodeId?: string) => void;
  reloadDraft: (isActive: () => boolean) => Promise<void>;
};

function failureLabel(kind: string): string {
  switch (kind) {
    case 'refused':
      return t('连接被拒绝');
    case 'reset':
      return t('连接被重置');
    case 'unreachable':
      return t('地址不可达');
    case 'dns':
      return t('域名解析失败');
    case 'timeout':
      return t('超时');
    case 'clock':
      return t('时钟偏差');
    case 'auth':
      return t('口令不一致');
    case 'http':
      return t('HTTP 错误');
    case 'content':
      return t('内容同步');
    case 'settings':
      return t('设置同步');
    default:
      return t('其他');
  }
}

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
        await window.reading.syncResolveSettingsConflict(key, choice);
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
    state.status = next;
    conflictManager.renderPending(next.status.pendingItems ?? []);
    if (enableInput) enableInput.checked = !!next.config.enabled;

    const libEnabled = next.librarySyncEnabled !== false;
    const enabled = !!next.config.enabled;
    const peers: any[] = next.config.peers || [];
    const connected = enabled && libEnabled && !!next.status.connected;
    const running = !!next.status.running;

    heroDot.className = 'sync-hero-dot';
    if (!libEnabled) {
      heroDot.classList.add('is-paused');
      heroTitle.textContent = t('当前资料库未启用同步');
    } else if (!enabled) {
      heroDot.classList.add('is-paused');
      heroTitle.textContent = t('已停止同步');
    } else if (running) {
      heroDot.classList.add('is-running');
      heroTitle.textContent = t('正在同步…');
    } else if (connected) {
      heroDot.classList.add('is-ok');
      heroTitle.textContent = t('已连接');
    } else {
      heroDot.classList.add('is-warn');
      heroTitle.textContent = peers.length ? t('未连接') : t('等待添加对端设备');
    }

    const lastOkText = next.status.lastOk ? t('上次成功：{0}', ago(next.status.lastOk)) : t('还没有成功同步过');
    const countsText = t('拉取 {0} 条 · 推送 {1} 条', next.status.pulled, next.status.pushed);
    heroMeta.textContent = [lastOkText, countsText].join('  ·  ');

    const canSyncNow = enabled && libEnabled && !running;
    syncNowButton.disabled = !canSyncNow;
    fullSyncButton.disabled = !libEnabled || running;

    const lines = document.createDocumentFragment();
    const row = (label: string, value: string, cls = '') => {
      const line = document.createElement('div');
      line.className = 'sync-status-line ' + cls;
      const name = document.createElement('span');
      name.className = 'sync-status-label';
      name.textContent = label;
      const val = document.createElement('span');
      val.className = 'sync-status-value';
      val.textContent = value;
      line.append(name, val);
      lines.append(line);
    };

    if (enabled && libEnabled && peers.length) {
      row(t('上次检查'), next.status.lastCheck ? ago(next.status.lastCheck) : t('尚未检查'));
    }
    row(t('设备名'), next.deviceName || state.name || t('（未设置）'));
    row(t('本机 ID'), next.deviceId.slice(0, 8) + '…');

    const syncState: any = next.status;
    const peerVersions: Record<string, string> = syncState.peerVersions || {};
    const localVersion = String(syncState.version || '—');
    const localText = localVersion + (syncState.build?.commit ? ' · ' + syncState.build.commit.slice(0, 8) : '');
    const remoteText = Object.entries(peerVersions)
      .map(
        ([address, ver]) =>
          address +
          '=' +
          ver +
          (syncState.peerBuilds?.[address]?.commit ? ' · ' + syncState.peerBuilds[address].commit.slice(0, 8) : ''),
      )
      .join(' · ');
    const mismatch = hasPeerBuildMismatch(
      String(syncState.version || ''),
      syncState.build,
      peerVersions,
      syncState.peerBuilds,
    );
    row(
      t('版本'),
      remoteText ? localText + ' · ' + remoteText : t('{0}（还没有连过对端）', localText),
      mismatch ? 'error' : '',
    );

    const failures = next.status.failures;
    if (failures && failures.total) {
      const ranked = Object.entries(failures.counts)
        .filter(([, count]) => count)
        .sort((left, right) => Number(right[1]) - Number(left[1]))
        .slice(0, 3)
        .map(([kind, count]) => failureLabel(kind) + ' ' + count);
      row(
        t('失败统计'),
        t('本次运行 {0} 次', failures.total) + (ranked.length ? ' · ' + ranked.join(' · ') : ''),
        'error',
      );
      for (const event of failures.recent.slice(0, 3)) {
        row(
          t('最近失败'),
          new Date(event.at).toLocaleTimeString(getLocale()) + ' · ' + failureLabel(event.kind) + ' · ' + event.message,
        );
      }
    }
    if (next.settingsConflicts) row(t('设置冲突'), t('{0} 项待选择', next.settingsConflicts), 'error');

    const logsAll: any[] = next.status.logs || [];
    const results: any[] = (next.status as any).peers || [];
    for (const peer of peers) {
      const result = results.find((item: any) => item.address === peer.address);
      const fallback = logsAll.find((entry: any) => entry.peer === peer.address);
      const active = (next.status as any).activePeer === peer.address;
      const detail = result
        ? result.ok
          ? t('✓ 成功 · {0}', ago(result.at))
          : t('✗ 失败 · {0} · {1}', ago(result.at), result.message)
        : active
          ? t('正在连接…')
          : fallback
            ? fallback.ok
              ? t('✓ 成功 · {0} · 拉 {1} / 推 {2}', ago(fallback.at), fallback.pulled, fallback.pushed)
              : t('✗ 失败 · {0} · {1}', ago(fallback.at), fallback.message)
            : t('尚未尝试');
      const label = peer.name === peer.address ? peer.address : peer.name + '（' + peer.address + '）';
      row(
        t('设备状态'),
        label + ' · ' + detail,
        result ? (result.ok ? 'ok' : 'error') : fallback ? (fallback.ok ? 'ok' : 'error') : '',
      );
    }

    const logs: any[] = (next.status.logs || []).slice(0, 10);
    if (logs.length) {
      const list = document.createElement('div');
      list.className = 'sync-log';
      const title = document.createElement('div');
      title.className = 'sync-log-title';
      title.textContent = t('最近同步记录（只在有变化或出错时记录）');
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = t('复制日志');
      copy.onclick = async () => {
        const text = logsAll.map(entry =>
          [
            new Date(entry.at).toLocaleString(getLocale()),
            entry.peer,
            entry.ok ? t('成功') : t('失败'),
            t('拉取 {0} / 推送 {1}', entry.pulled, entry.pushed),
            entry.ms + ' ms',
            entry.message,
          ].join(' · '),
        );
        try {
          await navigator.clipboard.writeText(text.join('\n'));
          copy.textContent = t('已复制');
        } catch {
          copy.textContent = t('复制失败');
        }
      };
      title.append(' ', copy);
      list.append(title);
      for (const entry of logs) {
        const line = document.createElement('div');
        line.className = 'sync-log-line' + (entry.ok ? '' : ' error');
        const time = document.createElement('span');
        time.className = 'sync-log-time';
        time.textContent = new Date(entry.at).toLocaleTimeString(getLocale());
        const peerEl = document.createElement('span');
        peerEl.className = 'sync-log-peer';
        peerEl.textContent = entry.peer;
        const msg = document.createElement('span');
        msg.className = 'sync-log-message';
        msg.textContent = (entry.ok ? '✓ ' : '✗ ') + entry.message + (entry.ms ? '（' + entry.ms + ' ms）' : '');
        line.append(time, peerEl, msg);
        list.append(line);
      }
      lines.append(list);
    }
    status.replaceChildren(lines);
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
    runFullSync();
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
  type DeviceGroup = { name: string; peers: Array<{ name: string; address: string }> };
  const groups: DeviceGroup[] = [];
  for (const peer of state.draft.peers) {
    const name = peer.name || peer.address;
    const existing = groups.find(group => group.name === name);
    if (existing) existing.peers.push(peer);
    else groups.push({ name, peers: [peer] });
  }
  const commit = (next: Array<{ name: string; address: string }>) => {
    state.draft.peers = next;
    void apply().then(saved => {
      if (saved && isActive()) deps.rerender();
    });
  };
  const rebuild = (target: DeviceGroup, name: string, addresses: string[]) => {
    const next: Array<{ name: string; address: string }> = [];
    for (const group of groups) {
      if (group === target) next.push(...addresses.map(address => ({ name, address })));
      else next.push(...group.peers);
    }
    return next;
  };
  function buildEditor(editorHost: HTMLElement, group: DeviceGroup): void {
    const gNameRow = document.createElement('label');
    gNameRow.className = 'setting-row';
    const gNameText = document.createElement('span');
    gNameText.textContent = t('设备名');
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.value = group.name;
    nameInput.setAttribute('aria-label', t('设备名'));
    gNameRow.append(gNameText, nameInput);
    const list = document.createElement('div');
    list.className = 'sync-device-editor-list';
    const draft = group.peers.map(peer => peer.address);
    const renderList = () => {
      list.replaceChildren();
      draft.forEach((address, index) => {
        const row = document.createElement('div');
        row.className = 'sync-address-row';
        const input = document.createElement('input');
        input.type = 'text';
        input.value = address;
        input.setAttribute('aria-label', t('对端地址'));
        input.onchange = () => {
          draft[index] = input.value.trim();
        };
        const drop = document.createElement('button');
        drop.type = 'button';
        drop.textContent = t('删除');
        drop.onclick = () => {
          draft.splice(index, 1);
          renderList();
        };
        row.append(input, drop);
        list.append(row);
      });
    };
    renderList();
    const addRow = document.createElement('div');
    addRow.className = 'sync-peer-add';
    const addInput = document.createElement('input');
    addInput.placeholder = '192.168.1.8:38641';
    addInput.setAttribute('aria-label', t('对端地址'));
    const add = document.createElement('button');
    add.type = 'button';
    add.textContent = t('＋ 添加地址');
    add.onclick = () => {
      const value = addInput.value.trim();
      if (!value) return;
      draft.push(value);
      addInput.value = '';
      renderList();
    };
    addRow.append(addInput, add);
    const actions = document.createElement('div');
    actions.className = 'sync-device-editor-actions';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'primary';
    save.textContent = t('保存');
    save.onclick = () => {
      list.querySelectorAll('input').forEach((input, index) => {
        if (index < draft.length) draft[index] = input.value;
      });
      const addresses = draft.map(address => address.trim()).filter(Boolean);
      if (!addresses.length) return;
      commit(rebuild(group, nameInput.value.trim() || group.name, addresses));
    };
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = t('取消');
    cancel.onclick = () => {
      editorHost.hidden = true;
    };
    actions.append(save, cancel);
    editorHost.append(gNameRow, list, addRow, actions);
  }
  if (!groups.length) {
    const empty = document.createElement('p');
    empty.className = 'preference-hint';
    empty.textContent = t('输入另一台设备的地址和端口以添加对端。');
    peers.append(empty);
  }
  for (const group of groups) {
    const card = document.createElement('div');
    card.className = 'sync-device';
    const head = document.createElement('div');
    head.className = 'sync-device-head';
    const name = document.createElement('span');
    name.className = 'sync-device-name';
    name.textContent = group.name;
    const count = document.createElement('span');
    count.className = 'sync-device-count';
    count.textContent = t('{0} 个地址', String(group.peers.length));
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.textContent = t('编辑');
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = t('移除');
    remove.onclick = () => {
      remove.disabled = true;
      commit(state.draft.peers.filter(peer => (peer.name || peer.address) !== group.name));
    };
    head.append(name, count, edit, remove);

    const addresses = document.createElement('div');
    addresses.className = 'sync-device-addresses';
    for (const peer of group.peers) {
      const row = document.createElement('div');
      row.className = 'sync-address-row';
      const peerHost = document.createElement('span');
      peerHost.className = 'sync-peer-host';
      peerHost.textContent = peer.address;
      const test = document.createElement('button');
      test.type = 'button';
      test.textContent = t('测试连接');
      const result = document.createElement('span');
      result.className = 'sync-address-result';
      result.setAttribute('role', 'status');
      test.onclick = async () => {
        test.disabled = true;
        result.textContent = t('测试中…');
        try {
          result.textContent = (await window.reading.syncTestPeer(peer.address)).message;
        } catch (error) {
          result.textContent = errorText(error);
        } finally {
          test.disabled = false;
        }
      };
      row.append(peerHost, test, result);
      addresses.append(row);
    }

    const editor = document.createElement('div');
    editor.className = 'sync-device-editor';
    editor.hidden = true;
    edit.onclick = () => {
      editor.hidden = !editor.hidden;
      if (!editor.hidden && !editor.childElementCount) buildEditor(editor, group);
    };
    card.append(head, addresses, editor);
    peers.append(card);
  }

  const addDeviceButtonRow = document.createElement('div');
  addDeviceButtonRow.className = 'sync-peer-add';
  const newDeviceName = document.createElement('input');
  newDeviceName.placeholder = t('设备名（如：笔记本）');
  newDeviceName.setAttribute('aria-label', t('对端设备名'));
  const newDeviceAddress = document.createElement('input');
  newDeviceAddress.placeholder = '192.168.1.8:38641';
  newDeviceAddress.setAttribute('aria-label', t('对端地址'));
  const addDeviceButton = document.createElement('button');
  addDeviceButton.type = 'button';
  addDeviceButton.textContent = t('＋ 添加设备');
  const submitDevice = () => {
    const address = newDeviceAddress.value.trim();
    if (!address) {
      newDeviceAddress.focus();
      return;
    }
    const name = newDeviceName.value.trim() || address;
    commit([...state.draft.peers, { name, address }]);
  };
  addDeviceButton.onclick = submitDevice;
  newDeviceAddress.onkeydown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submitDevice();
    }
  };
  addDeviceButtonRow.append(newDeviceName, newDeviceAddress, addDeviceButton);
  peers.append(addDeviceButtonRow);

  // 7. 底部可折叠诊断详情
  host.append(diagnostics);
  renderStatus(initialSync);
  if ((initialSync.status.failures?.total ?? 0) > 0) diagnostics.open = true;

  hint(t('使用可信局域网或 Tailscale 连接，两端填写相同口令并互相添加对端地址。开启后每 60 秒静默同步。'));
}
