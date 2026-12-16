/** 同步管理窗口编排：合并非重入刷新，管理设备配对与按库授权。 */
import { getLocale, t } from '../../core/i18n';
import type {
  DeviceCommand,
  DeviceContact,
  DeviceOverview,
  LibraryRegistry,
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
  createRefresh,
  deviceStatus,
  el,
  item,
  type ManagerAction,
  rates,
  timestamp,
} from './sync-overview';

declare global {
  interface Window {
    syncOverview: {
      read(): Promise<[LibraryRegistry, SyncState]>;
      manage(command: ManagerAction): Promise<LibrarySyncRow[]>;
      setEnabled(id: string, enabled: boolean): Promise<unknown>;
      libraries(): Promise<void>;
      storage(): Promise<{ libraryId: string; path: string; files: number; bytes: number; missing: boolean }>;
      shares(command: ShareCommand): Promise<LibraryShare[]>;
      devices(command: DeviceCommand): Promise<DeviceOverview>;
      settings(): Promise<void>;
      conflicts(): Promise<void>;
    };
  }
}

let deviceId = '';
let busy = false;
let stamp = '';
const dialog = document.querySelector<HTMLDialogElement>('#pair')!;
const activatePairTab = bindTabs(dialog);
const form = document.querySelector<HTMLFormElement>('#deviceForm')!;
const field = (key: string) => document.querySelector<HTMLInputElement>('#' + key)!;
const accept = document.querySelector<HTMLButtonElement>('#accept')!;
let lastRegistry: LibraryRegistry | undefined;
let lastShares: LibraryShare[] = [];
function renderPairExtras(action: 'add' | 'edit' | 'remove', device?: DeviceContact) {
  const shareBox = el('pairShareList');
  if (action !== 'edit' || !device || !lastRegistry) {
    shareBox.replaceChildren(item('p', t('设备配对完成后可在此直接勾选要共享的资料库。'), 'muted'));
  } else {
    const pairedDevice = lastDevices.paired.find(p => p.deviceId === device.deviceId);
    const nodes = lastRegistry.libraries.map(lib => {
      const current = lastShares.find(
        s =>
          s.sharedId === lib.sharedId &&
          s.deviceId === device.deviceId &&
          (s.status === 'accepted' || s.status === 'pending'),
      );
      const checked = Boolean(current);
      const label = document.createElement('label');
      label.className = 'check-row';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = checked;
      box.disabled =
        Boolean(current?.direction === 'in' && current.status === 'pending') ||
        (!checked && (Boolean(pairedDevice?.paused) || lib.syncEnabled === false));
      box.onchange = () => {
        box.checked = checked;
        if (checked && current) void manage({ action: 'revoke', inviteId: current.inviteId });
        else void manage({ action: 'invite', deviceId: device.deviceId, sharedId: lib.sharedId });
      };
      const wrap = item('span', '');
      wrap.append(item('b', lib.name), item('small', lib.sharedId));
      label.append(box, wrap);
      return label;
    });
    shareBox.replaceChildren(...nodes);
  }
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
          activatePairTab('general');
        });
        btn.type = 'button';
        return btn;
      }),
    );
  }
}
function promptDevice(action: 'add' | 'edit' | 'remove', device?: DeviceContact) {
  if (busy) return;
  const remove = action === 'remove';
  const title = remove ? t('移除设备“{0}”？', device?.name) : action === 'edit' ? t('编辑') : t('添加设备');
  form.reset();
  activatePairTab('general');
  el('pairTabs').hidden = remove;
  el('formTitle').textContent = title;
  el('fields').hidden = remove;
  form.noValidate = remove;
  field('peerId').readOnly = action === 'edit';
  field('peerId').value = device?.deviceId ?? '';
  field('peerName').value = device?.name ?? '';
  field('addresses').value = device?.addresses.join('\n') ?? '';
  el('prompt').textContent = remove
    ? t('移除后，绑定该设备的旧地址将停止主动同步。')
    : t('配对只登记设备，不会自动共享资料库。');
  el('formError').textContent = '';
  renderPairExtras(action, device);
  const submit = remove ? t('移除') : action === 'edit' ? t('保存') : t('确认配对');
  accept.textContent = submit;
  form.onsubmit = async event => {
    event.preventDefault();
    if (busy) return;
    const data = {
      deviceId: field('peerId').value.trim().toLowerCase(),
      name: field('peerName').value.trim(),
      addresses: field('addresses')
        .value.split(/[\s,，]+/)
        .filter(Boolean),
    };
    accept.disabled = true;
    accept.textContent = t('正在核对…');
    const done = await devices(action === 'remove' ? { action, deviceId: data.deviceId } : { action, device: data });
    accept.disabled = false;
    accept.textContent = submit;
    if (done) dialog.close();
  };
  dialog.showModal();
}

function deviceBlock(device: DeviceContact) {
  const block = item('div', '', 'block');
  block.append(item('b', device.name), item('small', device.deviceId), item('small', device.addresses.join(' / ')));
  return block;
}

function renderDevices(result: DeviceOverview, state: SyncState) {
  lastDevices = result;
  const { paired, discovered, discovering } = result;
  const stable = paired.map(({ traffic: _, ...device }) => device);
  const next = JSON.stringify([stable, discovered, discovering]);
  const refreshActivity = () => {
    const rows = el('paired').querySelectorAll<HTMLElement>('.activity');
    const byAddress = new Map(state.status.peers?.map(peer => [peer.address, peer]));
    const now = Date.now();
    for (let i = 0; i < paired.length; i++) {
      const row = rows[i],
        device = paired[i];
      if (!row) continue;
      const s = deviceStatus(state, device, now, byAddress);
      const sample = rates(device.traffic);
      if (row.dataset.state === s.state && row.dataset.label === s.title && row.dataset.rates === sample) continue;
      row.dataset.state = s.state;
      row.dataset.label = s.title;
      row.dataset.rates = sample;
      row.replaceChildren(badge(s), item('small', sample, 'rate'));
    }
  };
  if (next === stamp) {
    refreshActivity();
    return;
  }
  el('pairedTitle').textContent = t('已配对') + ' (' + paired.length + ')';
  stamp = next;
  const open = new Set([...el('paired').querySelectorAll('details[open]')].map(d => d.getAttribute('data-id')));
  const cards = result.paired.map(device => {
    const block = item('details', '', 'entry');
    block.dataset.id = device.deviceId;
    block.open = open.has(device.deviceId);
    const summary = item('summary', '');
    summary.append(item('b', device.name), item('span', '', 'activity'));
    const info = item('div', '', 'block');
    info.append(item('small', device.deviceId), item('small', device.addresses.join(' / ')));
    const controls = item('div', '', 'actions');
    const send = (action: 'resume' | 'verify' | 'pause') => void devices({ action, deviceId: device.deviceId });
    info.append(
      item(
        'small',
        device.paused ? t('已暂停') : t('上次验证') + ' · ' + timestamp(device.verifiedAt) + ' · ' + device.lastAddress,
      ),
    );
    controls.append(actionButton(t('编辑'), () => promptDevice('edit', device)));
    if (!device.paused) controls.append(actionButton(t('重新验证'), () => send('verify')));
    controls.append(
      actionButton(device.paused ? t('继续连接') : t('暂停'), () => send(device.paused ? 'resume' : 'pause')),
      actionButton(t('移除'), () => promptDevice('remove', device)),
    );
    info.append(controls);
    block.append(summary, info);
    return block;
  });
  const found = result.discovered.map(device => {
    const block = deviceBlock(device);
    const controls = item('div', '', 'actions');
    controls.append(actionButton(t('添加设备'), () => promptDevice('add', device)));
    block.append(controls);
    return block;
  });
  el('paired').replaceChildren(...(cards.length ? cards : [item('div', t('暂无配对设备。'), 'block muted')]));
  refreshActivity();
  el('found').replaceChildren(
    ...(found.length
      ? found
      : [item('div', result.discovering ? t('等待局域网广播…') : t('未发现其他设备。'), 'block muted')]),
  );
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
el('copy').textContent = t('复制设备标识');
el('copy').onclick = async () => {
  if (!deviceId) return;
  try {
    await navigator.clipboard.writeText(deviceId);
    el('copy').textContent = t('已复制');
  } catch {
    el('copy').textContent = t('复制失败');
  }
  window.setTimeout(() => {
    el('copy').textContent = t('复制设备标识');
  }, 1800);
};
el('pairedTitle').textContent = t('已配对');
el('lanTitle').textContent = t('局域网发现');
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
let sharingRendered = false;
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
    else block.append(item('small', t('将关联现有同标识资料库：{0}', existing.name)));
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
  const byLibrary = new Map<string, Map<string, LibraryShare>>();
  for (const share of rows) {
    let map = byLibrary.get(share.sharedId);
    if (!map) byLibrary.set(share.sharedId, (map = new Map()));
    const prior = map.get(share.deviceId);
    if (prior?.status !== 'pending' && prior?.status !== 'accepted') map.set(share.deviceId, share);
  }
  const expanded = new Set([...el('shareList').querySelectorAll('details[open]')].map(d => d.getAttribute('data-id')));
  const blocks = lastDevices.paired.length
    ? registry.libraries.map(lib => {
        const section = item('details', '', 'entry');
        const title = item('summary', lib.name);
        section.dataset.id = lib.sharedId;
        section.open = expanded.has(lib.sharedId) || (!sharingRendered && lib.id === registry.activeId);
        const block = item('div', '', 'block');
        const populate = () => {
          if (!section.open) {
            block.replaceChildren();
            return;
          }
          if (block.hasChildNodes()) return;
          block.append(item('small', lib.sharedId));
          for (const d of lastDevices.paired) {
            const current = byLibrary.get(lib.sharedId)?.get(d.deviceId);
            const inbound = current?.direction === 'in' && current.status === 'pending';
            const checked = current?.status === 'accepted' || current?.status === 'pending';
            const label = document.createElement('label'),
              toggle = document.createElement('input');
            toggle.type = 'checkbox';
            toggle.checked = checked;
            toggle.disabled = inbound || (!checked && (d.paused || lib.syncEnabled === false));
            toggle.onchange = () => {
              toggle.checked = checked;
              if (checked && current) void manage({ action: 'revoke', inviteId: current.inviteId });
              else void manage({ action: 'invite', deviceId: d.deviceId, sharedId: lib.sharedId });
            };
            const state =
              current?.status === 'pending'
                ? inbound
                  ? t('待处理邀请')
                  : t('等待对端接受')
                : current?.status === 'accepted'
                  ? t('已授权共享')
                  : current?.status === 'rejected'
                    ? t('邀请已拒绝')
                    : current?.status === 'revoked'
                      ? t('已停止共享')
                      : '';
            const status = [state, current?.queued ? t('等待送达') : '', d.paused ? t('已暂停') : '']
              .filter(Boolean)
              .join(' · ');
            label.append(toggle, item('span', d.name + ' · ' + d.deviceId.slice(0, 8)), item('small', status));
            block.append(label);
          }
        };
        section.append(title, block);
        section.ontoggle = populate;
        populate();
        return section;
      })
    : [];
  sharingRendered = lastDevices.paired.length > 0;
  el('shareList').replaceChildren(
    ...(lastDevices.paired.length ? blocks : [item('div', t('暂无配对设备。'), 'block muted')]),
  );
  el('shareRetry').hidden = !rows.some(r => r.queued);
}
el('shareTitle').textContent = t('按库共享');
el('shareHelp').textContent = t('勾选以邀请设备，取消勾选即停止共享。启用后该库仅允许已接受的设备同步。');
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
    deviceId = state.deviceId;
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
const renderOverview = createOverview(scheduler.change, cmd => void manage(cmd));
const refresh = scheduler.refresh;

el('pairTabGeneral').textContent = t('常规');
el('pairTabSharing').textContent = t('共享');
el('pairTabAdvanced').textContent = t('高级');
document.documentElement.lang = getLocale();
document.title = t('同步管理');
el('title').textContent = document.title;
el('libraries').textContent = t('资料库');
el('current').textContent = t('当前库');
el('otherTitle').textContent = t('其他资料库');
el('local').textContent = t('本机设备');
el('settings').textContent = t('同步设置');
el('conflicts').textContent = t('查看冲突');
for (const action of ['settings', 'conflicts'] as const) {
  el(action).onclick = () =>
    void window.syncOverview[action]().catch(() => {
      el('error').textContent = t('打开失败，请重试。');
    });
}
document.addEventListener('visibilitychange', refresh);
window.addEventListener('focus', refresh);
async function poll() {
  await refresh();
  window.setTimeout(poll, active && !document.hidden ? 1000 : 5000);
}
void poll();
