/** 同名的旧连接只在界面分组。配对及共享始终以设备标识为准。 */
import { getLocale, t } from '../../../core/i18n';
import type { DeviceOverview, SyncState } from '../../../core/model';
import type { SyncWidgets } from './index';
import { actionButton, badge, el, item } from './index';
import { timestamp, type Status } from './model';

type Peers = SyncState['config']['peers'];
type Change = (run: () => Promise<unknown>) => Promise<boolean>;

export function toggleText(resume: boolean) {
  return resume ? (getLocale() === 'en' ? 'Resume' : t('恢复')) : t('暂停');
}

export function deviceStats(
  connectionTest: SyncWidgets['connectionTest'],
  id: string,
  addresses: string[],
  lastSeen: number,
  status: string,
  info: HTMLElement,
  summary: HTMLElement,
) {
  const probe = connectionTest(id, addresses, lastSeen, at => timestamp(at, t('从未')));
  const line = (title: string, value: string, path: string) => {
    const row = item('div', '', 'row device-stat');
    const label = item('span', title);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const shape = document.createElementNS(svg.namespaceURI, 'path');
    shape.setAttribute('d', path);
    svg.append(shape);
    label.prepend(svg);
    row.append(label, item('span', value));
    return row;
  };
  const sync = line(t('同步状态'), status, 'M3 8h17l-4-4m5 12H4l4 4');
  sync.classList.add('sync-result');
  const seen = line(t('最后可见'), '', 'M2 12Q12 -4 22 12Q12 28 2 12ZM15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0');
  seen.lastElementChild!.replaceWith(probe.seen);
  const address = line(t('地址'), '', 'M10 14l4-4M8 11l-3 3a4 4 0 0 0 6 6l3-3M16 13l3-3a4 4 0 0 0-6-6l-3 3');
  address.lastElementChild!.append(...probe.lines);
  info.prepend(seen, sync, address);
  summary.append(probe.status);
  return probe.test;
}

function addressKey(value: string) {
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : 'http://' + value);
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || /\s/.test(value)) return '';
    return url.origin;
  } catch {
    return '';
  }
}

function editConnections(initialGroup: Peers, initialPeers: Peers, bound: Set<string>, change: Change) {
  const modal = el('peerEditor') as HTMLDialogElement;
  const form = el('peerForm') as HTMLFormElement;
  const input = el('connectionName') as HTMLInputElement;
  const lines = el('peerAddresses') as HTMLTextAreaElement;
  const error = el('peerError');
  const removeBtn = el('peerRemove') as HTMLButtonElement;
  const removeCancel = el('peerRemoveCancel') as HTMLButtonElement;
  const removeAccept = el('peerRemoveAccept') as HTMLButtonElement;
  let group = initialGroup;
  let expectedPeers = initialPeers;
  let savedKey = JSON.stringify([group[0]?.name ?? '', group.map(p => p.address)]);
  let attemptedKey = savedKey;
  const resetRemove = () => {
    removeBtn.hidden = false;
    removeCancel.hidden = removeAccept.hidden = true;
  };
  el('peerHeading').textContent = t('编辑设备');
  form.noValidate = false;
  input.readOnly = lines.readOnly = false;
  el('peerLabel').textContent = t('设备名');
  el('peerAddressesLabel').textContent = t('设备地址（每行一个，支持局域网和 Tailscale）');
  removeBtn.textContent = t('移除');
  removeCancel.textContent = t('取消');
  removeAccept.textContent = t('确定');
  resetRemove();
  removeBtn.onclick = () => {
    removeBtn.hidden = true;
    removeCancel.hidden = removeAccept.hidden = false;
  };
  removeCancel.onclick = resetRemove;
  modal.oncancel = event => {
    if (form.inert) event.preventDefault();
  };
  input.value = group[0]?.name ?? '';
  lines.value = group.map(p => p.address).join('\n');
  error.textContent = '';
  const commit = async (remove: boolean) => {
    if (form.inert) return;
    const name = input.value.trim();
    const addresses = lines.value
      .split('\n')
      .map(s => s.trim())
      .filter(Boolean);
    const currentKey = JSON.stringify([name, addresses]);
    if (!remove && currentKey === savedKey) {
      error.textContent = '';
      return;
    }
    if (!remove && currentKey === attemptedKey) return;
    if (!remove) attemptedKey = currentKey;
    const keys = addresses.map(addressKey);
    const peers = expectedPeers.filter(p => !group.includes(p));
    let inserted: Peers = [];
    if (!remove) {
      const used = new Set([...bound, ...peers.map(p => p.address)].map(addressKey));
      if (!name || !addresses.length || keys.includes('')) {
        error.textContent = t('请填写设备名和有效地址，每行一个地址。');
        return;
      }
      if (
        keys.length !== new Set(keys).size ||
        keys.some(key => used.has(key)) ||
        peers.some(p => p.name === name && !bound.has(p.address))
      ) {
        error.textContent = t('设备名或地址重复。');
        return;
      }
      if (peers.length + addresses.length > 50) {
        error.textContent = t('地址总数不能超过 50 个。');
        return;
      }
      const position = expectedPeers.indexOf(group[0]);
      const paused = group.every(p => p.paused);
      inserted = addresses.map(address => ({ name, address, paused }));
      peers.splice(position, 0, ...inserted);
    }
    error.textContent = '';
    form.inert = true;
    try {
      if (await change(() => window.syncControls!.syncConfigure({ peers, expectedPeers }))) {
        if (remove) modal.close();
        else {
          expectedPeers = peers;
          group = inserted;
          savedKey = currentKey;
        }
      } else error.textContent = t('正在核对…');
    } catch (e) {
      error.textContent = String(e).split('Error: ').pop() || t('同步失败');
    } finally {
      form.inert = false;
    }
  };
  input.oninput = lines.oninput = () => {
    attemptedKey = '';
  };
  input.onchange = () => void commit(false);
  lines.onchange = () => void commit(false);
  removeAccept.onclick = () => void commit(true);
  form.onsubmit = event => {
    event.preventDefault();
    void commit(false);
  };
  modal.showModal();
}

export function renderConnections(
  state: SyncState,
  devices: DeviceOverview,
  bound: Set<string>,
  change: Change,
  connectionTest: SyncWidgets['connectionTest'],
) {
  const peers = state.configuredPeers ?? state.config.peers;
  const groups = new Map<string, Peers>();
  for (const peer of peers) {
    if (bound.has(peer.address)) continue;
    const name = peer.name || peer.address;
    const group = groups.get(name) ?? [];
    group.push(peer);
    groups.set(name, group);
  }
  const toggle = el('devicesToggle') as HTMLButtonElement;
  const legacy = [...groups.values()].flat();
  const resume = devices.paired.every(d => d.paused) && legacy.every(peer => peer.paused);
  async function update(target: Peers, paused: boolean, all = false) {
    const error = el('deviceError');
    error.textContent = '';
    try {
      const changed = await change(async () => {
        const failures: string[] = [];
        if (target.some(p => !!p.paused !== paused)) {
          const next = peers.map(peer => (target.includes(peer) ? { ...peer, paused } : peer));
          await window.syncControls!.syncConfigure({ peers: next, expectedPeers: peers });
        }
        if (all)
          for (const device of devices.paired) {
            if (device.paused === paused) continue;
            try {
              await window.syncOverview.devices({ action: paused ? 'pause' : 'resume', deviceId: device.deviceId });
            } catch (reason) {
              failures.push(device.name + ' · ' + String(reason));
            }
          }
        if (failures.length) throw Error(t('未能更新以下设备：{0}', failures.join(' / ')));
      });
      if (!changed) error.textContent = t('正在核对…');
    } catch (reason) {
      error.textContent = String(reason);
    }
  }
  toggle.textContent = resume ? t('全部恢复') : t('全部暂停');
  toggle.onclick = () => void update(legacy, !resume, true);
  const count = devices.paired.length + groups.size;
  toggle.disabled = !count;
  el('pairedTitle').textContent = t('设备') + ' (' + count + ')';
  el('emptyDevices').textContent = t('暂无设备。');
  el('emptyDevices').hidden = count > 0;
  const list = el('peers');
  const expanded = new Set(Array.from(list.querySelectorAll<HTMLDetailsElement>('details[open]'), d => d.dataset.peer));
  const focused = document.activeElement?.closest<HTMLElement>('#peers details')?.dataset.peer;
  const selector = document.activeElement instanceof HTMLButtonElement ? 'button' : 'summary';
  const results = new Map(state.status.peers?.map(r => [r.address, r]));
  const blocks = Array.from(groups, ([name, group]) => {
    const block = item('details', '', 'entry');
    block.name = 'sync-devices';
    block.dataset.peer = name;
    block.open = expanded.has(name);
    const summary = item('summary', '');
    const info = item('div', '', 'block');
    const paused = group.every(p => p.paused);
    let lastSeen = 0;
    let latest = 0;
    let status: Status = { state: 'off', title: t('未连接') };
    let detailTitle = t('尚未检查');
    for (const peer of group) {
      const last = results.get(peer.address);
      const hit = last?.name === peer.name ? last : undefined;
      const result: Status = hit
        ? { state: hit.ok ? 'ok' : 'error', title: hit.ok ? t('已连接') : t('未连接') }
        : { state: 'off', title: t('未连接') };
      if (hit?.ok) lastSeen = Math.max(lastSeen, hit.at);
      if (hit && hit.at >= latest) {
        latest = hit.at;
        status = result;
        detailTitle = hit.ok ? t('上次同步成功') : t('上次同步失败');
      }
      if (hit && !hit.ok && hit.message) info.append(item('small', peer.address + ' · ' + hit.message, 'error'));
    }
    if (group.some(p => p.address === state.status.activePeer)) {
      status = { state: 'running', title: t('同步中') };
      detailTitle = t('同步中');
    }
    if (paused) {
      const label = getLocale() === 'en' ? 'Paused' : t('已暂停');
      status = { state: 'off', title: label };
      detailTitle = label;
    }

    summary.append(item('b', name), badge(status));
    const test = deviceStats(
      connectionTest,
      'legacy:' + name,
      group.map(p => p.address),
      lastSeen,
      detailTitle,
      info,
      summary,
    );
    const actions = item('div', '', 'actions');
    actions.append(
      actionButton(t('编辑'), () => editConnections(group, peers, bound, change)),
      test,
      actionButton(toggleText(paused), () => void update(group, !paused)),
    );
    info.append(actions);
    block.append(summary, info);
    return block;
  });
  list.replaceChildren(...blocks);
  if (focused)
    blocks
      .find(b => b.dataset.peer === focused)
      ?.querySelector<HTMLElement>(selector)
      ?.focus({ preventScroll: true });
}
