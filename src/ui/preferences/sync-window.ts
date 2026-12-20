/** 同步管理窗口编排：合并非重入刷新，管理设备配对与按库授权。 */
import { setIcon } from '../primitives';
import { ShareDraft, relation, shareStatus } from './sync-overview/sharing';
import { getLocale, t } from '../../core/i18n';
import type {
  DeviceCommand,
  DeviceContact,
  DeviceOverview,
  LibraryRegistry,
  LibraryConflicts,
  LibraryShare,
  LibrarySyncRow,
  ShareCommand,
  SyncState,
} from '../../core/model';
import {
  actionButton,
  badge,
  bindTabs,
  createOverview,
  type SyncWidgets,
  createRefresh,
  deviceStatus,
  deviceSyncDetail,
  deviceStats,
  toggleText,
  el,
  item,
  type ManagerAction,
  rates,
  timestamp,
} from './sync-overview';

declare global {
  interface Window {
    syncOverview: {
      windowAction(action: 'minimize' | 'maximize' | 'close'): void;
      read(): Promise<[LibraryRegistry, SyncState]>;
      manage(command: ManagerAction): Promise<LibrarySyncRow[]>;
      setEnabled(id: string, enabled: boolean): Promise<unknown>;
      libraries(): Promise<void>;
      inventory(id: string, sharedId: string): Promise<{ cards: number; assets: number }>;
      storage(): Promise<{ libraryId: string; path: string; files: number; bytes: number; missing: boolean }>;
      shares(command: ShareCommand): Promise<LibraryShare[]>;
      devices(command: DeviceCommand): Promise<DeviceOverview>;
      conflicts(id?: string, sharedId?: string): Promise<void>;
      forLibrary(sharedId: string): LibraryConflicts;
    };
  }
}

export function mountSyncWindow(widgets: SyncWidgets) {
  let busy = false;
  let stamp = '';
  const dialog = document.querySelector<HTMLDialogElement>('#pair')!;
  const activatePairTab = bindTabs(dialog);
  const form = document.querySelector<HTMLFormElement>('#deviceForm')!;
  const field = (key: string) => document.querySelector<HTMLInputElement>('#' + key)!;
  form.addEventListener(
    'invalid',
    event => {
      if (event.target === form.querySelector(':invalid'))
        activatePairTab(event.target === field('addresses') ? 'advanced' : 'general');
    },
    true,
  );
  let lastRegistry: LibraryRegistry | undefined;
  let lastShares: LibraryShare[] = [];
  function renderPairExtras(action: 'add' | 'edit' | 'remove', draft: ShareDraft, device?: DeviceContact) {
    const shareBox = el('pairShareList');
    if (action !== 'edit' || !device || !lastRegistry) {
      shareBox.replaceChildren(item('p', t('设备配对完成后可在此直接勾选要共享的资料库。'), 'muted'));
    } else {
      const paired = lastDevices.paired.find(d => d.deviceId === device.deviceId);
      shareBox.replaceChildren(...(paired ? lastRegistry.libraries.map(lib => draft.option(lib, paired, true)) : []));
    }
    el('discovery').hidden = action !== 'add';
    renderDiscovery();
  }
  function renderDiscovery() {
    const lanBox = el('pairLanList');
    const found = lastDevices.discovered;
    if (!found.length) {
      lanBox.replaceChildren(item('p', t('暂无已发现的局域网设备。'), 'muted'));
    } else {
      lanBox.replaceChildren(
        item('p', t('局域网发现的设备可点击直接填入。'), 'muted'),
        ...found.map(d => {
          const btn = actionButton(`${d.name} (${d.deviceId.slice(0, 8)}…) · ${d.addresses[0] ?? ''}`, () => {
            field('peerName').value = d.name;
            field('peerId').value = d.deviceId;
            field('addresses').value = d.addresses.join('\n');
            field('confirmed').checked = false;
            activatePairTab('general');
          });
          btn.type = 'button';
          return btn;
        }),
      );
    }
  }
  function promptDevice(action: 'add' | 'edit', device?: DeviceContact) {
    if (busy) return;
    const adding = action === 'add';
    const editing = action === 'edit';
    const title = editing ? t('编辑') : t('添加设备');
    form.reset();
    activatePairTab(editing ? 'advanced' : 'general');
    el('pairTabs').hidden = false;
    el('formTitle').textContent = title;
    el('fields').hidden = false;
    form.noValidate = false;
    field('peerId').readOnly = editing;
    field('peerId').value = device?.deviceId ?? '';
    field('peerName').value = device?.name ?? '';
    field('addresses').value = device?.addresses.join('\n') ?? '';
    el('prompt').textContent = t('配对只登记设备，不会自动共享资料库。');
    el('formError').textContent = '';
    let draft = new ShareDraft(lastShares);
    renderPairExtras(action, draft, device);
    form.querySelector('nav')!.hidden = true;
    const danger = el('pairDanger');
    const removeBtn = el('pairRemove') as HTMLButtonElement;
    const removeCancel = el('pairRemoveCancel') as HTMLButtonElement;
    const removeAccept = el('pairRemoveAccept') as HTMLButtonElement;
    danger.hidden = !editing;
    removeBtn.textContent = t('移除');
    removeCancel.textContent = t('取消');
    removeAccept.textContent = t('确定');
    const resetRemove = () => {
      removeBtn.hidden = false;
      removeCancel.hidden = removeAccept.hidden = true;
    };
    resetRemove();
    removeBtn.onclick = () => {
      removeBtn.hidden = true;
      removeCancel.hidden = removeAccept.hidden = false;
    };
    removeCancel.onclick = resetRemove;
    el('checkLabel').textContent = adding
      ? t('核对设备标识无误，勾选后立即配对。')
      : t('核对对方同步窗口显示的设备标识后再确认。');
    field('confirmed').onchange = () => {
      if (adding && field('confirmed').checked) form.requestSubmit();
    };
    if (editing) field('confirmed').checked = true;

    let prior = JSON.stringify(device && [device.deviceId, device.name, device.addresses]);
    const saveChanges = async (mode: 'add' | 'edit' | 'remove') => {
      if (busy) return;
      const data = {
        deviceId: field('peerId').value.trim().toLowerCase(),
        name: field('peerName').value.trim(),
        addresses: field('addresses')
          .value.split(/[\s,，]+/)
          .filter(Boolean),
      };
      const values = JSON.stringify([data.deviceId, data.name, data.addresses]);
      if (mode === 'edit' && values === prior && !el('pairShareList').querySelector('input:focus')) {
        // Still allow share-only save below
      }
      busy = true;
      form.inert = true;
      el('formError').textContent = '';
      try {
        const update = async () => {
          if (mode === 'edit' && values === prior) return;
          await window.syncOverview.devices(
            mode === 'remove' ? { action: 'remove', deviceId: data.deviceId } : { action: mode, device: data },
          );
          prior = values;
        };
        if (await scheduler.change(() => draft.save(window.syncOverview, update))) {
          if (mode !== 'edit') dialog.close();
          else {
            lastShares = await window.syncOverview.shares({ action: 'list' });
            draft = new ShareDraft(lastShares);
            renderPairExtras('edit', draft, device);
          }
        } else el('formError').textContent = t('正在核对…');
      } catch (error) {
        el('formError').textContent = String(error);
        if (mode === 'edit') {
          draft = new ShareDraft(lastShares);
          renderPairExtras('edit', draft, device);
        }
      } finally {
        if (adding) field('confirmed').checked = false;
        form.inert = busy = false;
      }
    };
    el('pairShareList').onchange = () => {
      if (editing) void saveChanges('edit');
    };
    field('peerName').onchange = () => {
      if (editing) void saveChanges('edit');
    };
    field('addresses').onchange = () => {
      if (editing) void saveChanges('edit');
    };
    removeAccept.onclick = () => void saveChanges('remove');
    form.onsubmit = event => {
      event.preventDefault();
      void saveChanges(action);
    };
    dialog.showModal();
  }

  function renderDevices(result: DeviceOverview, state: SyncState) {
    lastDevices = result;
    const { paired, discovered, discovering } = result;
    const structureKey = JSON.stringify(paired.map(d => [d.deviceId, d.name, d.addresses, d.paused]));
    const stable = paired.map(({ traffic: _, ...device }) => device);
    const next = JSON.stringify([
      stable,
      discovered,
      discovering,
      lastShares,
      lastRegistry,
      state.status.peers,
      state.config.peers,
    ]);
    const infoRow = (label: string, value: string, cls = '') => {
      const line = item('div', '', 'row' + (cls ? ' ' + cls : ''));
      line.append(item('span', label), item('span', value));
      return line;
    };
    const refreshActivity = () => {
      const byAddress = new Map(state.status.peers?.map(peer => [peer.address, peer]));
      const now = Date.now();
      for (const device of paired) {
        const block = el('paired').querySelector<HTMLDetailsElement>(`details[data-id="${device.deviceId}"]`);
        if (!block) continue;
        const row = block.querySelector<HTMLElement>('.activity');
        const s = deviceStatus(state, device, now, byAddress);
        const detail = deviceSyncDetail(state, device, now, byAddress);
        const sample = rates(device.traffic);
        if (row && (row.dataset.state !== s.state || row.dataset.label !== s.title)) {
          row.dataset.state = s.state;
          row.dataset.label = s.title;
          row.replaceChildren(badge(s));
        }
        const resultEl = block.querySelector('.sync-result span:last-child');
        if (resultEl && resultEl.textContent !== detail) resultEl.textContent = detail;
        const rateEl = block.querySelector('.device-rate span:last-child');
        if (rateEl && rateEl.textContent !== sample) rateEl.textContent = sample;
        const verifyEl = block.querySelector('.device-verified span:last-child');
        const verifyText = device.paused
          ? getLocale() === 'en'
            ? 'Paused'
            : t('已暂停')
          : timestamp(device.verifiedAt) + ' · ' + device.lastAddress;
        if (verifyEl && verifyEl.textContent !== verifyText) verifyEl.textContent = verifyText;
        const shareEl = block.querySelector('.device-shares span:last-child');
        const shared = lastRegistry?.libraries.flatMap(lib => {
          const share = relation(lastShares, lib.sharedId, device.deviceId);
          return share ? [(lib.displayName || lib.name) + ' · ' + shareStatus(share)] : [];
        });
        const shareText = shared?.length ? shared.join('\n') : t('未共享');
        if (shareEl && shareEl.textContent !== shareText) shareEl.textContent = shareText;
      }
    };
    if (next === stamp) {
      refreshActivity();
      return;
    }
    if (dialog.open && !el('discovery').hidden) renderDiscovery();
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
      const results =
        state.status.peers?.filter(r => device.addresses.includes(r.address) && r.at >= device.verifiedAt) ?? [];
      const seen = Math.max(device.verifiedAt, ...results.filter(r => r.ok).map(r => r.at));
      const test = deviceStats(widgets.connectionTest, device.deviceId, device.addresses, seen, '', info, summary);
      const rateRow = infoRow(t('传输速率'), rates(device.traffic), 'device-rate');
      rateRow.lastElementChild!.classList.add('rate');
      info.append(
        rateRow,
        infoRow(t('设备标识'), device.deviceId),
        infoRow(t('上次验证'), '', 'device-verified'),
        infoRow(t('共享资料库'), '', 'device-shares'),
        infoRow(t('对端剩余待发送 / 待应用'), t('未知')),
      );
      const controls = item('div', '', 'actions');
      const send = (action: 'resume' | 'verify' | 'pause') => void devices({ action, deviceId: device.deviceId });
      controls.append(
        actionButton(t('编辑'), () => promptDevice('edit', device)),
        test,
      );
      if (!device.paused) controls.append(actionButton(t('重新验证'), () => send('verify')));
      controls.append(actionButton(toggleText(device.paused), () => send(device.paused ? 'resume' : 'pause')));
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
    const output = dialog.open ? 'formError' : 'deviceError';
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
  el('add').textContent = t('添加设备');
  el('add').onclick = () => promptDevice('add');
  el('discover').textContent = t('发现设备');
  el('discover').onclick = () => void devices({ action: 'discover' });
  el('nameLabel').textContent = t('设备名');
  el('idLabel').textContent = t('设备标识');
  el('addressLabel').textContent = t('设备地址（每行一个，支持局域网和 Tailscale）');
  el('checkLabel').textContent = t('核对对方同步窗口显示的设备标识后再确认。');
  el('cancel').textContent = t('取消');
  el('cancel').onclick = () => {
    if (!busy) dialog.close();
  };
  dialog.oncancel = event => {
    if (busy) event.preventDefault();
  };
  for (const id of ['peerId', 'addresses'])
    el(id).oninput = () => {
      field('confirmed').checked = false;
    };

  let lastDevices: DeviceOverview = { paired: [], discovered: [], discovering: false };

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
    const pendingIds = new Set(pending.map(r => r.inviteId));
    for (const key of drafts.keys()) if (!pendingIds.has(key)) drafts.delete(key);
    const contactById = new Map(lastDevices.paired.map(d => [d.deviceId, d]));
    const libraryById = new Map(registry.libraries.map(l => [l.sharedId, l]));
    const invitations = pending.map(r => {
      const block = item('div', '', 'block');
      const device = contactById.get(r.deviceId);
      const existing = libraryById.get(r.sharedId);
      block.append(item('b', r.name + ' · ' + (device?.name ?? r.deviceId)), item('small', r.sharedId));
      const local = document.createElement('input');
      local.maxLength = 64;
      local.value = drafts.get(r.inviteId) ?? r.name;
      local.setAttribute('aria-label', t('本地库名'));
      local.oninput = () => drafts.set(r.inviteId, local.value);
      if (!existing) block.append(item('small', t('本地库名')), local);
      else block.append(item('small', t('将关联现有同标识资料库：{0}', existing.displayName || existing.name)));
      const actions = item('div', '', 'actions');
      actions.append(
        actionButton(
          existing ? t('接受并关联') : t('接受并选择父文件夹…'),
          () => void manage({ action: 'accept', inviteId: r.inviteId, name: local.value, existingId: existing?.id }),
        ),
        actionButton(t('拒绝邀请'), () => void manage({ action: 'reject', inviteId: r.inviteId })),
      );
      block.append(actions);
      return block;
    });
    el('invites').replaceChildren(...invitations);
    el('inbox').hidden = !invitations.length;
    el('shareRetry').hidden = !rows.some(r => r.queued);
  }
  el('inviteTitle').textContent = t('收到的共享邀请');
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
        !!state.traffic?.down;
      renderDevices(contacts, state);
      renderShares(registry, shares);
      renderOverview(registry, state, contacts, shares);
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

  el('local').textContent = t('本机设备');
  el('settings').textContent = t('同步设置');

  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('focus', refresh);
  async function poll() {
    await refresh();
    window.setTimeout(poll, active && !document.hidden ? 1000 : 5000);
  }
  void poll();
}
