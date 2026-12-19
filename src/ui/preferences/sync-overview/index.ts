/** 管理窗口的资料库控制、本机统计、远程结果与事件列表。 */
import { t } from '../../../core/i18n';
import type { DeviceOverview, LibraryRegistry, LibraryShare, ShareCommand, SyncState } from '../../../core/model';
import { createLibraryModal } from './dialogs';
import {
  elapsed,
  eventRows,
  libraryRows,
  type LibraryView,
  type ManagerAction,
  rates,
  type Status,
  timestamp,
} from './model';
export { bindTabs } from './dialogs';
export { createRefresh, deviceStatus, type LibraryView, type ManagerAction, rates, timestamp } from './model';

export function el(id: string) {
  const e = document.getElementById(id);
  if (!e) throw Error(id);
  return e;
}
export function item<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className = '') {
  const e = document.createElement(tag);
  e.textContent = text;
  e.className = className;
  return e;
}
function row(label: string, value: string) {
  const line = item('div', '', 'row');
  line.append(item('span', label), item('span', value));
  return line;
}
export function actionButton(label: string, fn: () => void) {
  const b = item('button', label);
  b.onclick = fn;
  return b;
}
export function badge(s: Status) {
  const b = item('span', s.title, 'phase');
  b.dataset.state = s.state;
  return b;
}
function put(id: string, text: string) {
  const node = el(id);
  if (node.textContent !== text) node.textContent = text;
}
function errorMessage(error: unknown) {
  return String(error).split('Error: ').pop() || t('同步失败');
}

/** 阅读点有独立清单。普通冲突数为零或同步暂停时仍可从主窗口查看。 */
export function bindPointIssueEntry() {
  const button = el('pointIssues');
  button.textContent = t('阅读点冲突');
  el('pointIssuesHint').textContent = t('阅读点不计入同步冲突总数。点击后，在同步设置的“冲突文件”中展开阅读点列表。');
  button.onclick = () =>
    void window.syncOverview.settings().catch(() => {
      el('error').textContent = t('打开失败，请重试。');
    });
}

export function createOverview(
  change: (fn: () => Promise<unknown>) => Promise<boolean>,
  onShare: (command: ShareCommand) => void,
) {
  let libraryStamp = '',
    metricsStamp = '',
    logStamp = '',
    peerStamp = '',
    locked = false;
  let lastRegistry: LibraryRegistry | undefined;
  let lastState: SyncState | undefined;
  let lastDevices: DeviceOverview | undefined;
  let lastShares: LibraryShare[] = [];
  const bridge = window.syncOverview;
  bindPointIssueEntry();
  const storage = el('storage') as HTMLDetailsElement;
  let storageTurn = 0,
    libraryId = '';
  const libraryModal = createLibraryModal({
    manage: command => manage(command),
    setEnabled: (id, enabled) => void action(() => bridge.setEnabled(id, enabled), t('同步开关已更新')),
    share: onShare,
    conflicts: () => void bridge.conflicts(),
  });
  put('storageTitle', t('当前库数据库文件（含 WAL，不含附件和独立索引）'));
  storage.ontoggle = async () => {
    const turn = ++storageTurn;
    if (!storage.open) return;
    put('files', t('正在统计…'));
    try {
      const summary = await bridge.storage();
      if (turn !== storageTurn || !storage.open) return;
      if (summary.libraryId !== libraryId) throw Error(t('资料库正在切换。'));
      const note = t('{0} 个文件 · {1} 字节', summary.files, summary.bytes.toLocaleString());
      put('files', summary.path + ' · ' + note + (summary.missing ? ' · ' + t('主库或历史库文件缺失') : ''));
    } catch {
      if (turn === storageTurn && storage.open) put('files', t('无法读取数据库文件信息'));
    }
  };
  async function action(run: () => Promise<unknown>, message: string) {
    if (locked) return;
    locked = true;
    el('controls').setAttribute('aria-busy', 'true');
    put('manageError', '');
    put('result', '');
    try {
      if (await change(run)) put('result', message);
    } catch (error) {
      put('manageError', errorMessage(error));
    } finally {
      locked = false;
      el('controls').removeAttribute('aria-busy');
    }
  }
  function manage(command: ManagerAction) {
    void action(
      () => bridge.manage(command),
      command.action === 'rescan' ? t('已请求重新扫描') : command.action === 'pause' ? t('已暂停') : t('已解除暂停'),
    );
  }

  function detail(view: LibraryView, snapshot: SyncState) {
    const { entry, paused, globalPause, disabled } = view;
    const stats = document.createDocumentFragment();
    const sharedNames = lastDevices?.paired
      .filter(d =>
        lastShares.some(s => s.sharedId === entry.sharedId && s.deviceId === d.deviceId && s.status === 'accepted'),
      )
      .map(d => d.name);
    stats.append(
      row(t('资料库标识'), entry.sharedId.slice(0, 12) + '…'),
      row(t('资料库路径'), entry.path ?? t('默认位置')),
      row(t('共享给'), sharedNames?.length ? sharedNames.join(', ') : t('未共享')),
      row(t('上次成功'), timestamp(view.lastOk, t('等待首次同步'))),
    );
    const checks = snapshot.status.restoreChecks;
    if (view.current && checks?.sharedId === entry.sharedId) {
      stats.append(row(t('整库回溯编号'), checks.generation?.slice(0, 12) ?? t('本机尚未回溯')));
      for (const { deviceId, check } of view.restoreDevices) {
        const d = lastDevices?.paired.find(d => d.deviceId === deviceId);
        if (!d) continue;
        const result = check
          ? (check.matched ? t('恢复记录一致') : t('恢复记录不同，已暂停同步')) + ' · ' + timestamp(check.at)
          : t('待核对恢复记录');
        const line = row(d.name, result);
        if (check && !check.matched) line.classList.add('error');
        stats.append(line);
      }
    }
    if (view.current) stats.append(row(t('上次检查'), timestamp(snapshot.status.lastCheck)));
    stats.append(row(t('同步冲突'), view.conflicts == null ? '—' : String(view.conflicts)));
    if (view.error) stats.append(item('small', view.error, 'error'));
    if (view.ready) {
      const controls = item('div', '', 'actions');
      const enable = actionButton(disabled ? t('启用此库同步') : t('停用此库同步'), () => {
        void action(() => bridge.setEnabled(entry.id, disabled), t('同步开关已更新'));
      });
      enable.dataset.do = 'enable';
      const pause = actionButton(paused ? t('恢复同步') : t('暂停'), () => {
        manage({ action: paused ? 'resume' : 'pause', libraryId: entry.id });
      });
      pause.dataset.do = 'pause';
      pause.disabled = globalPause || disabled;
      const rescan = actionButton(t('重新扫描'), () => manage({ action: 'rescan', libraryId: entry.id }));
      rescan.dataset.do = 'rescan';
      rescan.disabled = !view.canRescan || globalPause || disabled || paused || view.badge.state === 'running';
      const edit = actionButton(t('编辑'), () => {
        if (lastRegistry && lastState && lastDevices) {
          libraryModal.open({
            registry: lastRegistry,
            state: lastState,
            devices: lastDevices,
            shares: lastShares,
            view,
          });
        }
      });
      edit.dataset.do = 'edit';
      controls.append(enable, pause, rescan, edit);
      stats.append(controls);
    }
    return stats;
  }
  function renderLibraries(registry: LibraryRegistry, snapshot: SyncState, shares: LibraryShare[]) {
    const view = libraryRows(snapshot, shares);
    const rows = registry.libraries.map(entry => view(entry, entry.id === registry.activeId));
    const stamp = JSON.stringify([
      rows,
      snapshot.status.lastCheck,
      snapshot.config.enabled,
      snapshot.paused,
      snapshot.status.restoreChecks,
      shares,
      lastDevices?.paired.map(d => [d.deviceId, d.name]),
    ]);
    if (stamp === libraryStamp) return;
    const current = rows.find(v => v.current);
    if (!current) throw Error(t('同步状态不可用'));
    put('libraries', t('资料库') + ' (' + rows.length + ')');
    put('active', current.entry.name);
    put('summary', current.badge.title);
    el('summary').dataset.state = current.badge.state;
    const open = new Set([...el('list').querySelectorAll('details[open]')].map(d => d.getAttribute('data-id')));
    const focus = document.activeElement instanceof HTMLButtonElement ? document.activeElement : undefined;
    const focused = focus?.closest<HTMLElement>('[data-id]')?.dataset.id;
    el('metrics').dataset.id = current.entry.id;
    el('metrics').replaceChildren(detail(current, snapshot));
    const others = rows.filter(v => !v.current);
    el('others').hidden = !others.length;
    el('list').replaceChildren(
      ...others.map(v => {
        const block = item('details', '', 'entry');
        const line = item('summary', '');
        line.append(item('b', v.entry.name), badge(v.badge));
        const body = item('div', '', 'block');
        const expand = () => {
          if (block.open && !body.hasChildNodes()) body.append(detail(v, snapshot));
        };
        block.dataset.id = v.entry.id;
        block.open = open.has(v.entry.id);
        block.ontoggle = expand;
        block.append(line, body);
        expand();
        return block;
      }),
    );
    if (focused && focus?.dataset.do) {
      for (const button of el('controls').querySelectorAll<HTMLButtonElement>('button[data-do]')) {
        if (button.dataset.do === focus.dataset.do && button.closest<HTMLElement>('[data-id]')?.dataset.id === focused)
          button.focus({ preventScroll: true });
      }
    }
    el('all').hidden = !snapshot.libraries;
    put('global', snapshot.paused ? t('恢复全部') : t('暂停全部'));
    el('global').onclick = () => manage({ action: snapshot.paused ? 'resume' : 'pause' });
    const rescan = el('rescanAll') as HTMLButtonElement;
    rescan.disabled =
      !!snapshot.paused || !rows.some(v => v.canRescan && !v.disabled && !v.paused && v.badge.state !== 'running');
    rescan.onclick = () => manage({ action: 'rescan' });
    libraryStamp = stamp;
  }
  function renderDevice(state: SyncState, devices: DeviceOverview) {
    const { status, config } = state;
    const port = state.port ?? config.port;
    const addr =
      state.listening === false ? '' : state.addresses?.map(a => a.kind + ' · ' + a.address + ':' + port).join(' / ');
    const stamp = JSON.stringify([
      state.deviceId,
      state.deviceName,
      state.listening,
      port,
      devices.discovering,
      addr,
      status.version,
    ]);
    if (stamp !== metricsStamp) {
      const content = el('device');
      put('headerDevice', state.deviceName || '');
      put('device-name', state.deviceName || '—');
      content.replaceChildren(row(t('设备标识'), state.deviceId));
      const link = row(t('同步正文速率（近 5 秒）'), '');
      link.lastElementChild!.id = 'rates';
      const up = row(t('运行时间'), '');
      up.lastElementChild!.id = 'uptime';
      content.append(link, row(t('监听端口'), state.listening === false ? t('未监听') : String(port)));
      if (addr) content.append(row(t('本机地址'), addr));
      content.append(
        row(t('局域网发现'), devices.discovering ? t('已启用') : t('未启用')),
        up,
        row(t('版本'), status.version ?? '—'),
      );
      metricsStamp = stamp;
    }
    put('rates', rates(state.traffic));
    put('uptime', state.uptime == null ? '—' : elapsed(state.uptime));
    const peers = JSON.stringify([config.peers, status.peers, status.activePeer]);
    if (peers === peerStamp) return;
    const results = new Map(status.peers?.map(r => [r.address, r]));
    const list = el('peers');
    const expanded = new Set(
      Array.from(list.querySelectorAll<HTMLDetailsElement>('details[open]'), d => d.dataset.peer),
    );
    const focus = document.activeElement?.closest<HTMLElement>('#peers details')?.dataset.peer;
    const blocks = config.peers.map(peer => {
      const last = results.get(peer.address);
      const hit = last?.name === peer.name ? last : undefined;
      const recent: Status = hit
        ? { state: hit.ok ? 'ok' : 'error', title: hit.ok ? t('上次同步成功') : t('上次同步失败') }
        : { state: 'off', title: t('尚未检查') };
      const status: Status =
        state.status.activePeer === peer.address ? { state: 'running', title: t('正在同步…') } : recent;
      const block = item('details', '', 'entry');
      block.dataset.peer = JSON.stringify([peer.address, peer.name]);
      block.open = expanded.has(block.dataset.peer);
      const summary = item('summary', '');
      summary.append(item('b', peer.name || peer.address), badge(status));
      const info = item('div', '', 'block');
      info.append(item('small', peer.address));
      if (hit) {
        const result = row(t('最近结果'), recent.title);
        result.dataset.state = recent.state;
        info.append(result, item('small', timestamp(hit.at)));
        if (!hit.ok && hit.message) info.append(item('small', hit.message, 'error'));
      }
      block.append(summary, info);
      return block;
    });
    el('remote').replaceChildren(t('当前库连接'), item('span', String(blocks.length)));
    list.replaceChildren(...(blocks.length ? blocks : [item('div', t('在同步设置中添加远程设备。'), 'block muted')]));
    if (focus)
      blocks
        .find(b => b.dataset.peer === focus)
        ?.querySelector('summary')
        ?.focus({ preventScroll: true });
    peerStamp = peers;
  }
  function renderLogs(snapshot: SyncState) {
    const stamp = JSON.stringify(eventRows(snapshot, false));
    if (stamp === logStamp) return;
    for (const id of ['changes', 'events']) {
      const rows = eventRows(snapshot, id === 'changes');
      const list = rows.map(log => {
        const block = item('div', '', 'block log');
        block.dataset.state = log.ok ? 'ok' : 'error';
        block.append(
          item('b', log.peer),
          item('small', timestamp(log.at) + ' · ' + Math.max(0, log.ms) + ' ms'),
          item('div', log.message),
        );
        return block;
      });
      put(id + 'Title', (id === 'changes' ? t('最近更改') : t('事件日志')) + ' (' + list.length + ')');
      el(id).replaceChildren(...(list.length ? list : [item('div', t('暂无记录'), 'block muted')]));
    }
    logStamp = stamp;
  }
  put('manageLibraries', t('管理资料库…'));
  el('manageLibraries').onclick = () => void action(() => bridge.libraries(), '');
  put('rescanAll', t('全部重新扫描'));
  put('history', t('当前库同步记录'));
  return (registry: LibraryRegistry, state: SyncState, devices: DeviceOverview, shares: LibraryShare[]) => {
    lastRegistry = registry;
    lastState = state;
    lastDevices = devices;
    lastShares = shares;
    if (libraryId !== registry.activeId) {
      storageTurn++;
      storage.open = false;
      put('files', '');
      libraryId = registry.activeId;
    }
    const view = libraryRows(state, shares);
    const rows = registry.libraries.map(entry => view(entry, entry.id === registry.activeId));
    renderLibraries(registry, state, shares);
    renderDevice(state, devices);
    renderLogs(state);
    libraryModal.refresh(registry, state, devices, shares, rows);
  };
}
