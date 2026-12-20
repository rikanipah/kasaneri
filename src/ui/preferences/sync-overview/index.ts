/** 管理窗口的资料库控制、本机统计、远程结果与事件列表。 */
import { t } from '../../../core/i18n';
import type { DeviceOverview, LibraryRegistry, LibraryShare, SyncState } from '../../../core/model';
import type { LibraryConflicts, SyncPendingItem } from '../../../core/model';

export interface SyncWidgets {
  connectionTest(
    id: string,
    addresses: string[],
    lastSeen: number,
    format: (at: number) => string,
  ): {
    test: HTMLButtonElement;
    status: HTMLElement;
    seen: HTMLElement;
    lines: HTMLElement[];
  };
  createConflictManager(options: {
    controls: LibraryConflicts;
    section: (title: string) => HTMLElement;
    hosts?: {
      content: HTMLElement;
      schedule: HTMLElement;
      points: HTMLElement;
      settings: HTMLElement;
      onCounts?: (counts: { content: number; schedule: number; settings: number }) => void;
    };
    openConflicts: (id?: string) => void;
    retryPending: () => Promise<void>;
    fullSync: () => Promise<void>;
  }): { renderPending: (items: SyncPendingItem[]) => void };
}
export { deviceStats, toggleText } from './connections';
import { toggleText, renderConnections } from './connections';
import { createLibraryModal, bindTabs } from './dialogs';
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
export {
  createRefresh,
  deviceStatus,
  deviceSyncDetail,
  type LibraryView,
  type ManagerAction,
  rates,
  timestamp,
} from './model';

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

/** 阅读点有独立清单。普通冲突数为零或同步暂停时仍可从管理窗口查看。 */
export function bindPointIssueEntry(open: () => Promise<void>) {
  const button = el('pointIssues');
  button.textContent = t('阅读点冲突');
  el('pointIssuesHint').textContent = t('阅读点不计入同步冲突总数。');
  button.onclick = () =>
    void open().catch(() => {
      el('error').textContent = t('打开失败，请重试。');
    });
}

export function createOverview(
  { createConflictManager, connectionTest }: SyncWidgets,
  change: (fn: () => Promise<unknown>) => Promise<boolean>,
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
  const conflictPanel = el('conflictPanel') as HTMLDialogElement;
  const activateConflictTab = bindTabs(conflictPanel);
  const controls = window.syncControls!;
  const tabLabel = (base: string, n: number | string) => `${base} (${n})`;
  const setCounts = ({ content = 0, schedule = 0, settings = 0 } = {}) => {
    put('conflictTabContent', tabLabel(t('内容'), content));
    put('conflictTabSchedule', tabLabel(t('排程'), schedule));
    put('conflictTabSettings', tabLabel(t('设置'), settings));
  };
  put('pointIssuesHint', t('阅读点不计入同步冲突总数。'));
  el('pointIssues').addEventListener('click', () => {
    const details = el('conflictPointsHost').querySelector('details');
    if (details) details.open = true;
  });
  let conflictVisit = 0;
  function showConflicts(view: LibraryView) {
    // 同一弹窗会复用，重开同一库也要忽略上次打开时发出的请求。
    const visit = ++conflictVisit;
    const isCurrent = () => visit === conflictVisit && conflictPanel.open;
    const report = (message: string) => {
      if (isCurrent()) put('conflictError', message);
    };
    const browse = (id?: string) =>
      void bridge
        .conflicts(id, view.entry.sharedId)
        .then(() => {
          if (isCurrent()) conflictPanel.close();
        })
        .catch(() => report(t('打开失败，请重试。')));
    const hosts = {
      content: el('conflictPanelContent'),
      schedule: el('conflictPanelSchedule'),
      points: el('conflictPointsHost'),
      settings: el('conflictPanelSettings'),
    };
    for (const host of Object.values(hosts)) host.replaceChildren();
    setCounts();
    put('pointIssues', tabLabel(t('阅读点'), 0));
    activateConflictTab('content');
    el('conflictError').textContent = '';
    const libApi = bridge.forLibrary(view.entry.sharedId);
    const manager = createConflictManager({
      controls: libApi,
      section(title) {
        put('conflictHeading', title + ' · ' + (view.entry.displayName || view.entry.name));
        return hosts.content;
      },
      hosts: {
        ...hosts,
        onCounts(counts) {
          if (isCurrent()) setCounts(counts);
        },
      },
      openConflicts: browse,
      retryPending: async () => pending(await controls.syncNow()),
      fullSync: async () => pending(await controls.syncFullContent()),
    });
    void libApi
      .syncPointIssues(null)
      .then(page => {
        if (isCurrent())
          put('pointIssues', tabLabel(t('阅读点'), page.next ? `${page.items.length}+` : page.items.length));
      })
      .catch(() => {});
    function pending(snapshot: SyncState) {
      if (isCurrent()) manager.renderPending(snapshot.status.pendingItems ?? []);
    }
    conflictPanel.classList.add('expanded');
    conflictPanel.showModal();

    if (view.current)
      void controls
        .syncStatus()
        .then(pending)
        .catch(error => report(errorMessage(error)));
  }
  const libraryModal = createLibraryModal({ manage: command => manage(command), change });
  async function action(run: () => Promise<unknown>, message: string | (() => string)) {
    if (locked) return;
    locked = true;
    el('controls').setAttribute('aria-busy', 'true');
    const inDialog = (el('libraryModal') as HTMLDialogElement).open;
    const feedback = inDialog ? 'libError' : 'manageError';
    put(feedback, '');
    put('result', '');
    try {
      if (await change(run)) put(inDialog ? 'libError' : 'result', typeof message === 'string' ? message : message());
    } catch (error) {
      put(feedback, errorMessage(error));
    } finally {
      locked = false;
      el('controls').removeAttribute('aria-busy');
    }
  }
  const full = el('runFull') as HTMLButtonElement;
  const confirm = el('fullConfirm');
  full.textContent = t('全量同步内容');
  put('fullWarning', t('会扫描本机全部卡片、为缺失的卡片补建内容版本，然后立刻同步一轮。'));
  put('fullCancel', t('取消'));
  put('fullAccept', t('确定'));
  full.onclick = () => {
    confirm.hidden = false;
  };
  el('fullCancel').onclick = () => {
    confirm.hidden = true;
  };
  el('fullAccept').onclick = () => {
    confirm.hidden = true;
    if (full.disabled) return;
    let captured = 0;
    void action(
      async () => {
        const next = await controls.syncFullContent();
        captured = next.prepared?.captured ?? 0;
      },
      () =>
        captured
          ? t('已补建 {0} 张卡片的内容版本并完成一轮同步。', captured)
          : t('全部卡片内容均已有版本记录，已完成一轮同步。'),
    );
  };
  function manage(command: ManagerAction) {
    void action(
      () => bridge.manage(command),
      command.action === 'rescan' ? t('已请求重新扫描') : command.action === 'pause' ? t('已暂停') : t('已解除暂停'),
    );
  }

  const inventoryResults = new Map<string, string>();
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
    if (view.current) {
      stats.append(row(t('上次检查'), timestamp(snapshot.status.lastCheck)));
      const progress = snapshot.status;
      const count = (n?: number) => (progress.pendingCountsKnown && n != null ? String(n) : t('未知'));
      stats.append(row(t('待发送正文'), count(progress.dirtyContent)));
      stats.append(row(t('待应用正文'), count(progress.contentPending)));
      stats.append(row(t('待重放操作'), count(progress.stagedOps)));
      const latest = eventRows(snapshot, true)[0];
      if (latest) stats.append(row(t('最近更改'), timestamp(latest.at)));
    }
    const inventory = row(t('卡片 / 附件'), '');
    const prior = inventoryResults.get(entry.sharedId);
    const size = actionButton(prior ?? t('统计'), async () => {
      size.disabled = true;
      size.textContent = t('正在统计…');
      try {
        const counts = await bridge.inventory(entry.id, entry.sharedId);
        size.textContent = counts.cards.toLocaleString() + ' / ' + counts.assets.toLocaleString();
        inventoryResults.set(entry.sharedId, size.textContent);
      } catch {
        size.textContent = t('未知');
      } finally {
        size.disabled = false;
      }
    });
    size.dataset.do = 'inventory';
    inventory.lastElementChild!.append(size);
    stats.append(inventory);
    stats.append(row(t('同步冲突'), view.conflicts == null ? '—' : String(view.conflicts)));
    if (view.error) stats.append(item('small', view.error, 'error'));
    if (view.ready) {
      const controls = item('div', '', 'actions');
      const pause = actionButton(toggleText(paused || disabled || globalPause), () => {
        if (disabled) {
          void action(async () => {
            if (paused) await bridge.manage({ action: 'resume', libraryId: entry.id });
            await bridge.setEnabled(entry.id, true);
          }, t('已解除暂停'));
        } else manage({ action: paused ? 'resume' : 'pause', libraryId: entry.id });
      });
      pause.dataset.do = 'pause';
      pause.disabled = globalPause;
      const conflicts = actionButton(t('查看冲突'), () => showConflicts(view));
      conflicts.dataset.do = 'conflicts';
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
      controls.append(pause, rescan, conflicts, edit);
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
      snapshot.status.logs?.[0]?.at,
      snapshot.status.pendingCountsKnown,
      snapshot.status.contentPending,
      snapshot.status.dirtyContent,
      snapshot.status.stagedOps,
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
    const name = current.entry.displayName || current.entry.name;
    if (!libraryStamp) (el('active-panel') as HTMLDetailsElement).open = rows.length === 1;
    put('active', name);
    put('history', t('同步记录'));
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
        line.append(item('b', v.entry.displayName || v.entry.name), badge(v.badge));
        const body = item('div', '', 'block');
        body.append(detail(v, snapshot));
        block.name = 'sync-libraries';
        block.dataset.id = v.entry.id;
        block.open = open.has(v.entry.id);
        block.append(line, body);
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
    const participating = rows.filter(row => !row.disabled);
    const resume = snapshot.paused || (participating.length > 0 && participating.every(row => row.paused));
    const global = el('global') as HTMLButtonElement;
    global.disabled = !snapshot.paused && !participating.length;
    global.textContent = resume ? t('全部恢复') : t('全部暂停');
    global.onclick = () => {
      if (resume && !snapshot.paused) {
        void action(async () => {
          for (const row of participating) await bridge.manage({ action: 'resume', libraryId: row.entry.id });
        }, t('已解除暂停'));
      } else manage({ action: resume ? 'resume' : 'pause' });
    };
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
      state.listening === false ? '' : state.addresses?.map(a => a.kind + ' · ' + a.address + ':' + port).join('\n');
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
      put('device-name', state.deviceName || '—');
      content.replaceChildren(row(t('设备标识'), state.deviceId));
      const link = row(t('同步正文速率（近 5 秒）'), '');
      link.lastElementChild!.id = 'rates';
      const up = row(t('运行时间'), '');
      up.lastElementChild!.id = 'uptime';
      content.append(link, row(t('监听端口'), state.listening === false ? t('未监听') : String(port)));
      if (addr) {
        const addresses = row(t('本机地址'), addr);
        addresses.classList.add('local-addresses');
        content.append(addresses);
      }
      content.append(
        row(t('局域网发现'), devices.discovering ? t('已启用') : t('未启用')),
        up,
        row(t('版本'), status.version ?? '—'),
      );
      metricsStamp = stamp;
    }
    put('rates', rates(state.traffic));
    put('uptime', state.uptime == null ? '—' : elapsed(state.uptime));
    const bound = new Set(devices.paired.flatMap(d => d.addresses));
    const peers = JSON.stringify([
      devices.paired.map(d => [d.deviceId, d.paused]),
      [...bound],
      state.configuredPeers ?? config.peers,
      status.peers,
      status.activePeer,
    ]);
    if (peers === peerStamp) return;
    renderConnections(state, devices, bound, change, connectionTest);
    peerStamp = peers;
  }
  function renderLogs(snapshot: SyncState) {
    const events = snapshot.logs ?? eventRows(snapshot, false);
    const stamp = JSON.stringify(events);
    if (stamp === logStamp) return;
    for (const id of ['changes', 'events']) {
      const rows = id === 'changes' ? events.filter(e => e.ok) : events;
      const list = rows.map(log => {
        const block = item('div', '', 'block log');
        block.dataset.state = log.ok ? 'ok' : 'error';
        block.append(
          item('b', [log.library, log.peer].filter(Boolean).join(' · ')),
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
  return (registry: LibraryRegistry, state: SyncState, devices: DeviceOverview, shares: LibraryShare[]) => {
    lastRegistry = registry;
    lastState = state;
    lastDevices = devices;
    lastShares = shares;
    const view = libraryRows(state, shares);
    const rows = registry.libraries.map(entry => view(entry, entry.id === registry.activeId));
    const current = rows.find(v => v.current);
    const unavailable = !current || current.disabled || current.paused || state.paused || state.status.running;
    full.disabled = Boolean(unavailable || state.librarySyncEnabled === false);
    if (full.disabled) confirm.hidden = true;
    renderLibraries(registry, state, shares);
    renderDevice(state, devices);
    renderLogs(state);
    libraryModal.refresh(rows, devices, shares);
  };
}
