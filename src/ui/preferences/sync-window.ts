import { mountForcePanel } from './sync-overview/force-panel';
/** 同步管理窗口编排：合并非重入刷新，管理设备配对与按库授权。 */

import { getLocale, t } from '../../core/i18n';
import type {
  DeviceCommand,
  DeviceOverview,
  ForceSyncProgress,
  LibraryConflicts,
  LibraryRegistry,
  LibraryShare,
  LibrarySyncRow,
  ShareCommand,
  SyncState,
} from '../../core/model';
import { setIcon } from '../primitives';
import {
  actionButton,
  badge,
  createOverview,
  createRefresh,
  deviceHeaderStatus,
  deviceSyncDetail,
  el,
  infoRow,
  item,
  type ManagerAction,
  remotePendingText,
  statRow,
  type SyncWidgets,
  timestamp,
  toggleText,
  updateDevicesHeader,
} from './sync-overview';
import { pendingDetails } from './sync-overview/pending';
import { trafficText } from './sync-overview/device-logs';
import { connectionProbes } from './sync-overview/probes';
import { createPairDialogController } from './sync-pair-dialog';

declare global {
  interface Window {
    syncOverview: {
      windowAction(action: 'minimize' | 'maximize' | 'close'): void;
      read(): Promise<[LibraryRegistry, SyncState]>;
      manage(command: ManagerAction): Promise<LibrarySyncRow[]>;
      setEnabled(id: string, enabled: boolean): Promise<unknown>;
      setGroup(id: string, group: string): Promise<unknown>;
      renameLibrary(id: string, name: string): Promise<unknown>;
      libraries(): Promise<void>;
      pickDirectory(defaultPath?: string): Promise<string | null>;
      addLibraryPath(folderPath: string): Promise<{ id: string }>;
      moveLibraryPath(id: string, sharedId: string, folderPath: string): Promise<{ path: string; retained?: string }>;
      inventory(id: string, sharedId: string): Promise<{ cards: number; assets: number }>;
      storage(): Promise<{ libraryId: string; path: string; files: number; bytes: number; missing: boolean }>;
      shares(command: ShareCommand): Promise<LibraryShare[]>;
      devices(command: DeviceCommand): Promise<DeviceOverview>;
      inspectForceSync(sharedId: string): Promise<import('../../core/model').ForceInspection>;
      executeForceSync(sharedId: string, overrideGenerations?: string[]): Promise<boolean>;
      adoptForceSync(sharedId: string, confirmation?: unknown): Promise<boolean>;
      onForceProgress?(listener: (progress: ForceSyncProgress) => void): () => void;
      conflicts(id?: string, sharedId?: string): Promise<void>;
      forLibrary(sharedId: string): LibraryConflicts;
    };
  }
}

export function mountSyncWindow(widgets: SyncWidgets, onStatus?: (state: SyncState) => void) {
  let busy = false;
  let stamp = '';
  let lastRegistry: LibraryRegistry | undefined;
  let lastShares: LibraryShare[] = [];
  let lastDevices: DeviceOverview = { paired: [], discovered: [], discovering: false };

  let deviceReqCount = 0;
  let shareInviteCount = 0;
  const refreshForce = mountForcePanel(updateRequestsHeader);
  function updateRequestsHeader() {
    const total = deviceReqCount + shareInviteCount + el('forceRequestList').childElementCount;
    el('deviceRequestsTitle').textContent = total ? `${t('设备请求')} (${total})` : t('设备请求');
    el('emptyDeviceRequests').textContent = t('暂无设备请求。');
    el('emptyDeviceRequests').hidden = total > 0;
  }

  let seenNoticeAt = 0;
  function renderDeviceRequests(
    requests: NonNullable<DeviceOverview['requests']>,
    outgoing: NonNullable<DeviceOverview['outgoing']>,
    notices: NonNullable<DeviceOverview['notices']>,
  ) {
    deviceReqCount = requests.length + outgoing.length;
    updateRequestsHeader();
    const latestNotice = notices.find(n => n.at > seenNoticeAt);
    if (latestNotice) {
      seenNoticeAt = latestNotice.at;
      el('deviceError').textContent =
        latestNotice.kind === 'rejected'
          ? `${latestNotice.name} · ${t('邀请已拒绝')}`
          : `${latestNotice.name} · ${t('已取消或超时')}`;
    }
    const list = el('deviceRequestList');
    const reqKey = JSON.stringify([requests, outgoing]);
    if (list.dataset.key === reqKey) return;
    list.dataset.key = reqKey;
    const incomingCards = requests.map(req => {
      const card = item('div', '', 'request-card');
      const meta = item('div', '', 'request-meta');
      const idLine = item('span', req.deviceId, 'lan-device-sub');
      idLine.title = req.deviceId;
      const addrText = req.addresses.join(' · ');
      const addrLine = item('span', addrText, 'lan-device-sub');
      addrLine.title = addrText;
      meta.append(item('b', req.name), idLine, addrLine);
      const actions = item('div', '', 'request-actions');
      const acceptBtn = actionButton(
        t('同意'),
        () => void devices({ action: 'accept-request', deviceId: req.deviceId }),
      );
      acceptBtn.className = 'primary';
      const rejectBtn = actionButton(
        t('拒绝'),
        () => void devices({ action: 'reject-request', deviceId: req.deviceId }),
      );
      actions.append(acceptBtn, rejectBtn);
      card.append(meta, actions);
      return card;
    });
    const outgoingCards = outgoing.map(req => {
      const card = item('div', '', 'request-card');
      const meta = item('div', '', 'request-meta');
      const idLine = item('span', req.deviceId, 'lan-device-sub');
      idLine.title = req.deviceId;
      const addrText = req.addresses.join(' · ');
      const addrLine = item('span', addrText, 'lan-device-sub');
      addrLine.title = addrText;
      meta.append(item('b', `${req.name} · ${t('等待对端接受')}`), idLine, addrLine);
      const actions = item('div', '', 'request-actions');
      actions.append(actionButton(t('取消'), () => void devices({ action: 'cancel-request', deviceId: req.deviceId })));
      card.append(meta, actions);
      return card;
    });
    list.replaceChildren(...incomingCards, ...outgoingCards);
  }

  function renderDevices(result: DeviceOverview, state: SyncState) {
    lastDevices = result;
    const { paired, discovered, discovering } = result;
    updateDevicesHeader(paired, scheduler.change);
    renderDeviceRequests(result.requests ?? [], result.outgoing ?? [], result.notices ?? []);
    const structureKey = JSON.stringify(paired.map(d => [d.deviceId, d.name, d.addresses, d.paused]));
    const stable = paired.map(({ traffic: _, probes: __, ...device }) => device);
    const next = JSON.stringify([
      stable,
      discovered,
      discovering,
      lastShares,
      lastRegistry,
      state.status.peers,
      state.config.peers,
    ]);
    const refreshActivity = () => {
      const byAddress = new Map(state.status.peers?.map(peer => [peer.address, peer]));
      const now = Date.now();
      for (const device of paired) {
        const block = el('paired').querySelector<HTMLDetailsElement>(`details[data-id="${device.deviceId}"]`);
        if (!block) continue;
        const row = block.querySelector<HTMLElement>('.activity');
        const probes = connectionProbes(device, state, now);
        const current = probes === device.probes ? device : { ...device, probes };
        const s = deviceHeaderStatus(state, current, now, byAddress);
        const detail = deviceSyncDetail(state, current, now, byAddress);
        const sample = trafficText(device.traffic);
        if (row && (row.dataset.state !== s.state || row.dataset.label !== s.title)) {
          row.dataset.state = s.state;
          row.dataset.label = s.title;
          row.replaceChildren(badge(s));
        }
        const peerAts =
          state.status.peers
            ?.filter(r => device.addresses.includes(r.address) && r.ok && r.at >= device.verifiedAt)
            .map(r => r.at) ?? [];
        const probeAts = probes.filter(p => p.ok).map(p => p.at);
        const seenAt = Math.max(device.verifiedAt, ...peerAts, ...probeAts);
        const seenEl = block.querySelector('.device-seen span:last-child');
        const seenText = timestamp(seenAt, t('未知'));
        if (seenEl && seenEl.textContent !== seenText) seenEl.textContent = seenText;
        const resultEl = block.querySelector('.sync-result span:last-child');
        if (resultEl && resultEl.textContent !== detail) resultEl.textContent = detail;
        const probeByAddr = new Map(probes.map(p => [p.address, p]));
        block.querySelectorAll<HTMLElement>('.device-addresses .peer-line').forEach(line => {
          const addr = line.dataset.address || '';
          const small = line.querySelector('small');
          if (!small) return;
          const probe = device.paused || state.paused ? undefined : probeByAddr.get(addr);
          if (probe) {
            if (small.textContent !== probe.message) small.textContent = probe.message;
            small.className = probe.ok ? '' : 'error';
            small.hidden = false;
          } else {
            small.textContent = '';
            small.className = '';
            small.hidden = true;
          }
        });
        const latency = probes.filter(p => p.ok && p.ms != null).sort((a, b) => b.at - a.at)[0];
        const delayEl = block.querySelector('.device-delay span:last-child');
        const delay = latency && now - latency.at < 600000 && s.state !== 'warning' ? latency.ms + ' ms' : t('未知');
        if (delayEl && delayEl.textContent !== delay) delayEl.textContent = delay;
        const rateEl = block.querySelector('.device-rate span:last-child');
        if (rateEl && rateEl.textContent !== sample) rateEl.textContent = sample;
        const verifyEl = block.querySelector('.device-verified span:last-child');
        const verifyText =
          [timestamp(device.verifiedAt, ''), device.lastAddress].filter(Boolean).join(' · ') || t('未知');
        if (verifyEl && verifyEl.textContent !== verifyText) verifyEl.textContent = verifyText;
        const remotePendingEl = block.querySelector('.device-remote-pending span:last-child');
        const remotePending = remotePendingText(device, state, now);
        if (remotePendingEl && remotePendingEl.textContent !== remotePending)
          remotePendingEl.textContent = remotePending;
        pendingDetails(block, device, state, lastShares, lastRegistry);
      }
    };
    if (next === stamp) {
      refreshActivity();
      return;
    }
    pairDialog.refreshDiscovery();
    stamp = next;
    // 仅在设备列表增删、改名、地址或暂停态变化时重建节点；验证或状态刷新原地更新，防止闪烁。
    if (el('paired').dataset.structure === structureKey) {
      refreshActivity();
      return;
    }
    el('paired').dataset.structure = structureKey;
    const open = new Set([...el('paired').querySelectorAll('details[open]')].map(d => d.getAttribute('data-id')));
    const cards = result.paired.map(device => {
      const block = item('details', '', 'entry');
      block.name = 'sync-devices';
      block.dataset.id = device.deviceId;
      block.open = open.has(device.deviceId);
      const summary = item('summary', '');
      summary.append(item('b', device.name), item('span', '', 'activity'));
      const info = item('div', '', 'block');
      const seenRow = statRow(
        t('最后可见'),
        '',
        'M2 12Q12 -4 22 12Q12 28 2 12ZM15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
        'device-seen',
      );
      const syncRow = statRow(t('同步状态'), '', 'M3 8h17l-4-4m5 12H4l4 4', 'sync-result');
      const addrRow = statRow(
        t('地址'),
        '',
        'M10 14l4-4M8 11l-3 3a4 4 0 0 0 6 6l3-3M16 13l3-3a4 4 0 0 0-6-6l-3 3',
        'device-addresses',
      );
      addrRow.lastElementChild!.append(
        ...device.addresses.map(address => {
          const line = item('div', '', 'peer-line');
          line.dataset.address = address;
          const small = item('small', '');
          small.hidden = true;
          line.append(item('span', address), small);
          return line;
        }),
      );
      if (!device.addresses.length) addrRow.lastElementChild!.textContent = t('未知');
      const rateRow = infoRow(t('传输速率'), '', 'device-rate');
      rateRow.lastElementChild!.classList.add('rate');
      info.append(
        seenRow,
        syncRow,
        addrRow,
        infoRow(t('延迟'), '', 'device-delay'),
        rateRow,
        infoRow(t('设备标识'), device.deviceId || t('未知')),
        infoRow(t('上次验证'), '', 'device-verified'),
        infoRow(t('共享资料库'), '', 'device-shares'),
        infoRow(t('对端剩余待发送 / 待应用'), t('未知'), 'device-remote-pending'),
        infoRow(t('未同步的项目'), '', 'device-pending'),
      );
      const controls = item('div', '', 'actions');
      const send = (action: 'resume' | 'pause' | 'probe') => void devices({ action, deviceId: device.deviceId });
      controls.append(actionButton(toggleText(device.paused), () => send(device.paused ? 'resume' : 'pause')));
      if (!device.paused) controls.append(actionButton(t('重新检测'), () => send('probe')));
      controls.append(actionButton(t('编辑'), () => pairDialog.promptDevice('edit', device)));
      info.append(controls);
      block.append(summary, info);
      return block;
    });
    el('paired').replaceChildren(...cards);
    refreshActivity();
  }

  async function devices(command: DeviceCommand) {
    if (busy) return false;
    busy = true;
    const output = pairDialog.dialog.open ? 'formError' : 'deviceError';
    el(output).textContent = '';
    try {
      return await scheduler.change(() => window.syncOverview.devices(command));
    } catch (error) {
      el(output).textContent = String(error).split('Error: ').pop() ?? String(error);
      return false;
    } finally {
      busy = false;
    }
  }
  const pairDialog = createPairDialogController({
    getBusy: () => busy,
    setBusy: value => {
      busy = value;
    },
    getState: () => ({ registry: lastRegistry, shares: lastShares, devices: lastDevices }),
    setShares: shares => {
      lastShares = shares;
    },
    change: work => scheduler.change(work),
    sendDevice: command => devices(command),
  });

  let sharingBusy = false,
    sharingStamp = '';
  const drafts = new Map<string, string>();
  async function manage(command: ShareCommand) {
    if (sharingBusy) return;
    sharingBusy = true;
    el('shareError').textContent = '';
    try {
      await scheduler.change(() => window.syncOverview.shares(command));
    } catch (error) {
      el('shareError').textContent = String(error).split('Error: ').pop() ?? String(error);
    } finally {
      sharingBusy = false;
      sharingStamp = '';
    }
  }
  function renderShares(registry: LibraryRegistry, rows: LibraryShare[]) {
    const next = JSON.stringify([
      registry,
      lastDevices.paired.map(({ deviceId, name, paused }) => [deviceId, name, paused]),
      rows,
    ]);
    if (sharingBusy || next === sharingStamp) return;
    sharingStamp = next;
    const pending = rows.filter(r => r.direction === 'in' && r.status === 'pending');
    shareInviteCount = pending.length;
    updateRequestsHeader();
    const pendingIds = new Set(pending.map(r => r.inviteId));
    for (const key of drafts.keys()) if (!pendingIds.has(key)) drafts.delete(key);
    const contactById = new Map(lastDevices.paired.map(d => [d.deviceId, d]));
    const libraryById = new Map(registry.libraries.map(l => [l.sharedId, l]));
    const invitations = pending.map(r => {
      const block = item('div', '', 'request-card invite-card');
      const device = contactById.get(r.deviceId);
      const existing = libraryById.get(r.sharedId);
      const meta = item('div', '', 'request-meta');
      const devLine = item('span', `${t('设备名')}：${device?.name ?? r.deviceId}`, 'lan-device-sub');
      const idLine = item('span', `${t('标识')}：${r.sharedId}`, 'lan-device-sub');
      idLine.title = r.sharedId;
      const libLine = item('span', `${t('库名')}：${r.name}`, 'lan-device-sub');
      meta.append(item('b', t('请求共享资料库')), devLine, idLine, libLine);
      if (existing) meta.append(item('small', t('将关联现有同标识资料库：{0}', existing.displayName || existing.name)));
      const actions = item('div', '', 'request-actions');
      const acceptBtn = actionButton(
        existing ? t('接受并关联') : t('接受并选择存放路径…'),
        () => void manage({ action: 'accept', inviteId: r.inviteId, name: r.name, existingId: existing?.id }),
      );
      acceptBtn.className = 'primary';
      const rejectBtn = actionButton(t('拒绝'), () => void manage({ action: 'reject', inviteId: r.inviteId }));
      actions.append(acceptBtn, rejectBtn);
      block.append(meta, actions);
      return block;
    });
    el('invites').replaceChildren(...invitations);
    el('shareRetry').hidden = !rows.some(r => r.queued);
  }
  el('shareRetry').textContent = t('重试发送');
  el('shareRetry').onclick = () => void manage({ action: 'retry' });

  let active = false;
  const scheduler = createRefresh(
    () =>
      Promise.all([
        window.syncOverview.read(),
        window.syncOverview.devices({ action: 'list' }),
        window.syncOverview.shares({ action: 'list' }),
      ]),
    ([[registry, state], contacts, shares]) => {
      lastRegistry = registry;
      lastShares = shares;
      active =
        !!state.status.running ||
        !!state.libraries?.some(row => row.running) ||
        !!state.traffic?.up ||
        !!state.traffic?.down ||
        (!state.paused && !!state.config.enabled && contacts.paired.some(d => !d.paused && !d.probes?.some(p => p.ok)));
      renderDevices(contacts, state);
      renderShares(registry, shares);
      refreshForce(registry, state, shares);
      renderOverview(registry, state, contacts, shares);
      renderSyncToggle(state);
      onStatus?.(state);
      el('error').textContent = '';
    },
    () => {
      el('error').textContent = t('同步状态不可用');
    },
    () => !document.hidden,
  );
  const renderOverview = createOverview(widgets, scheduler.change);
  const refresh = scheduler.refresh;

  el('pairTabGeneral').textContent = t('常规');
  el('pairTabSharing').textContent = t('共享');
  el('pairTabAdvanced').textContent = t('地址');
  document.documentElement.lang = getLocale();
  document.title = t('同步管理');
  el('title').textContent = document.title;
  const buttons = [
    ['minimize', 'minus', t('最小化')],
    ['maximize', 'maximize-2', t('最大化或还原')],
    ['close', 'x', t('关闭')],
  ] as const;
  for (const [action, icon, label] of buttons) {
    const button = el(action);
    setIcon(button, icon);
    button.title = label;
    button.setAttribute('aria-label', label);
    button.onclick = () => window.syncOverview.windowAction(action);
  }
  for (const modal of document.querySelectorAll('dialog')) {
    const heading = modal.querySelector('h2')!;
    const bar = item('div', '', 'dialog-bar');
    const actions = item('div', '', 'window-buttons');
    heading.replaceWith(bar);
    bar.append(heading, actions);
    modal.setAttribute('aria-labelledby', heading.id);
    for (const [action] of buttons) {
      const control = el(action).cloneNode(true) as HTMLButtonElement;
      control.removeAttribute('id');
      control.className = 'dialog-' + action;
      control.onclick = () => {
        if (action === 'minimize') window.syncOverview.windowAction('minimize');
        if (action === 'maximize') modal.classList.toggle('expanded');
        if (action === 'close') modal.requestClose();
      };
      actions.append(control);
    }
    modal.addEventListener('close', () => modal.classList.remove('expanded'));
  }
  el('settingsHeading').textContent = t('同步设置');
  el('libraries').textContent = t('资料库');

  let syncToggling = false;
  let globalPaused = true;
  const syncToggleBtn = el('syncToggle') as HTMLButtonElement;
  syncToggleBtn.textContent = t('恢复同步');
  const renderSyncToggle = (state: SyncState) => {
    globalPaused = Boolean(state.paused);
    if (!syncToggling) {
      syncToggleBtn.disabled = false;
      syncToggleBtn.textContent = globalPaused ? t('恢复同步') : t('暂停同步');
    }
  };
  syncToggleBtn.onclick = async () => {
    if (syncToggling) return;
    syncToggling = true;
    syncToggleBtn.disabled = true;
    el('error').textContent = '';
    try {
      await window.syncOverview.manage({ action: globalPaused ? 'resume' : 'pause' });
      await refresh();
    } catch (reason) {
      el('error').textContent = String(reason).split('Error: ').pop() || t('同步失败');
    } finally {
      syncToggling = false;
      syncToggleBtn.disabled = false;
    }
  };

  el('local').textContent = t('本机设备');
  el('settings').textContent = t('同步设置');

  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('focus', refresh);
  async function poll() {
    await refresh();
    window.setTimeout(poll, document.hidden ? 5000 : active ? 1000 : 2000);
  }
  void poll();
}
