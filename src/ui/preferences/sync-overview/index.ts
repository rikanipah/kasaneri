/** 管理窗口的资料库控制、本机统计、远程结果与事件列表。 */
import { t } from '../../../core/i18n';
import type {
  DeviceOverview,
  LibraryConflicts,
  LibraryRegistry,
  LibraryShare,
  SyncPendingItem,
  SyncState,
} from '../../../core/model';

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
      structure?: HTMLElement;
      schedule: HTMLElement;
      settings: HTMLElement;
      onCounts?: (counts: { content: number; structure: number; schedule: number; settings: number }) => void;
    };
    openConflicts: (id?: string) => void;
    retryPending: () => Promise<void>;
    fullSync: () => Promise<void>;
  }): { renderPending: (items: SyncPendingItem[]) => void };
}
export { deviceHeaderStatus, remotePendingText, statRow, toggleText, updateDevicesHeader } from './connections';

import { toggleText } from './connections';
import { createDeviceAndLogsRenderer } from './device-logs';
import { bindTabs, createAddLibraryModal, createLibraryModal } from './dialogs';
import {
  eventRows,
  type LibraryView,
  libraryGapRows,
  libraryRows,
  type ManagerAction,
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

export function infoRow(label: string, value: string, cls = '') {
  const line = item('div', '', 'row' + (cls ? ' ' + cls : ''));
  line.append(item('span', label), item('span', value));
  return line;
}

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
/** 资料库行「查看冲突 (N)」的数字：未知显示 —，非零数字标 kn-conflict-count-positive（样式由样式表负责）。 */
export function conflictCountSpan(count?: number) {
  const known = typeof count === 'number' && Number.isFinite(count);
  const span = item('span', known ? String(count) : '—');
  if (known && count > 0) span.className = 'kn-conflict-count-positive';
  return span;
}
export function badge(s: Status) {
  const b = item('span', s.title, 'phase');
  b.dataset.state = s.state;
  if (s.tone) b.dataset.tone = s.tone;
  return b;
}
function put(id: string, text: string) {
  const node = el(id);
  if (node.textContent !== text) node.textContent = text;
}
function errorMessage(error: unknown) {
  return String(error).split('Error: ').pop() || t('同步失败');
}

export function createOverview(
  { createConflictManager, connectionTest }: SyncWidgets,
  change: (fn: () => Promise<unknown>) => Promise<boolean>,
) {
  let libraryStamp = '',
    locked = false;
  const { renderDevice, renderLogs } = createDeviceAndLogsRenderer(change, connectionTest);
  let lastRegistry: LibraryRegistry | undefined;
  let lastState: SyncState | undefined;
  let lastDevices: DeviceOverview | undefined;
  let lastShares: LibraryShare[] = [];
  const bridge = window.syncOverview;
  const conflictPanel = el('conflictPanel') as HTMLDialogElement;
  const activateConflictTab = bindTabs(conflictPanel);
  const controls = window.syncControls!;
  const tabLabel = (base: string, n: number | string) => `${base} (${n})`;
  // 四类冲突固定按序：卡片内容、结构、排程、设置；结构独立为第二类，不再并入内容计数。
  const setCounts = ({ content = 0, structure = 0, schedule = 0, settings = 0 } = {}) => {
    put('conflictTabContent', tabLabel(t('卡片内容冲突'), content));
    put('conflictTabStructure', tabLabel(t('结构冲突'), structure));
    put('conflictTabSchedule', tabLabel(t('排程冲突'), schedule));
    put('conflictTabSettings', tabLabel(t('设置冲突'), settings));
  };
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
      structure: el('conflictPanelStructure'),
      schedule: el('conflictPanelSchedule'),
      settings: el('conflictPanelSettings'),
    };
    for (const host of Object.values(hosts)) host.replaceChildren();
    setCounts();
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
  const addLibraryModal = createAddLibraryModal(change);
  // 外部按 sharedId 打开指定资料库编辑器的强制同步页签；仅当前库可用，避免跨库串用。
  document.addEventListener('open-force-tab', event => {
    const sharedId = (event as CustomEvent<string | undefined>).detail;
    if (!sharedId || !lastRegistry || !lastState || !lastDevices) return;
    const entry = lastRegistry.libraries.find(row => row.id === lastRegistry!.activeId);
    if (!entry || entry.sharedId !== sharedId) return;
    const view = libraryRows(lastState, lastShares)(entry, true);
    if (!view.ready || view.disabled) return;
    libraryModal.open(
      { registry: lastRegistry, state: lastState, devices: lastDevices, shares: lastShares, view },
      'force',
    );
  });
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
    void action(() => bridge.manage(command), command.action === 'rescan' ? t('已请求重新扫描') : '');
  }

  const inventoryResults = new Map<string, string>();
  const inventoryStamps = new Map<string, string>();
  const inventoryInflight = new Set<string>();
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
      row(
        t('上一次同步成功'),
        view.lastOk ? [view.lastOkPeer || t('未知'), timestamp(view.lastOk)].join(' · ') : t('等待首次同步'),
      ),
    );
    const checks = snapshot.status.restoreChecks;
    if (view.current && checks?.sharedId === entry.sharedId) {
      stats.append(row(t('整库回溯编号'), checks.generation?.slice(0, 12) ?? t('本机尚未回溯')));
      for (const { deviceId, check } of view.restoreDevices) {
        if (!check || check.matched) continue;
        const device = lastDevices?.paired.find(d => d.deviceId === deviceId);
        const line = row(device?.name ?? deviceId, t('恢复记录不同，已暂停同步'));
        line.classList.add('error');
        stats.append(line);
      }
    }
    const sharedDevices = (lastDevices?.paired ?? []).filter(d => sharedNames?.includes(d.name));
    for (const gap of libraryGapRows(snapshot, entry.sharedId, sharedDevices)) stats.append(row(gap.label, gap.value));
    if (view.current && snapshot.status.receivedIds)
      stats.append(row(t('本轮已接收对象'), String(snapshot.status.receivedIds.length)));
    const pending =
      view.current &&
      (snapshot.status.pendingPush ||
        snapshot.status.dirtyContent ||
        snapshot.status.contentPending ||
        snapshot.status.stagedOps);
    const step = view.syncStep ?? (pending ? 0 : view.badge.state === 'ok' ? 4 : undefined);
    stats.append(row(t('待同步'), step == null ? t('未知') : step + ' / 4 · ' + step * 25 + '%'));
    if (view.current) {
      const latest = eventRows(snapshot, true)[0];
      if (latest) stats.append(row(t('最近更改'), timestamp(latest.at)));
    }
    const inventory = row(t('卡片 / 附件'), '');
    const prior = inventoryResults.get(entry.sharedId);
    const size = inventory.lastElementChild as HTMLElement;
    size.dataset.do = 'inventory';
    size.textContent = prior ?? '…';
    const invStamp = `${entry.id}:${view.lastOk ?? 0}:${snapshot.status.dirtyContent ?? ''}:${snapshot.status.contentPending ?? ''}`;
    const loadInventory = async () => {
      if (inventoryInflight.has(entry.sharedId)) return;
      inventoryInflight.add(entry.sharedId);
      try {
        const counts = await bridge.inventory(entry.id, entry.sharedId);
        const text = counts.cards.toLocaleString() + ' / ' + counts.assets.toLocaleString();
        inventoryResults.set(entry.sharedId, text);
        inventoryStamps.set(entry.sharedId, invStamp);
        if (size.isConnected) size.textContent = text;
      } catch {
        if (size.isConnected && !inventoryResults.has(entry.sharedId)) size.textContent = t('未知');
      } finally {
        inventoryInflight.delete(entry.sharedId);
      }
    };
    if (inventoryStamps.get(entry.sharedId) !== invStamp) void loadInventory();
    stats.append(inventory);
    stats.append(row(t('同步冲突'), view.conflicts == null ? '—' : String(view.conflicts)));
    if (view.error) stats.append(item('small', view.error, 'error'));
    if (view.ready) {
      const controls = item('div', '', 'actions');
      const pause = actionButton(toggleText(paused || disabled), () => {
        if (disabled) {
          void action(async () => {
            if (paused) await bridge.manage({ action: 'resume', libraryId: entry.id });
            await bridge.setEnabled(entry.id, true);
          }, '');
        } else manage({ action: paused ? 'resume' : 'pause', libraryId: entry.id });
      });
      pause.dataset.do = 'pause';
      const conflicts = actionButton('', () => showConflicts(view));
      conflicts.dataset.do = 'conflicts';
      conflicts.append(t('查看冲突') + ' (', conflictCountSpan(view.conflicts), ')');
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
      snapshot.status.pendingPush,
      snapshot.status.logs?.[0]?.at,
      snapshot.status.pendingCountsKnown,
      snapshot.status.contentPending,
      snapshot.status.dirtyContent,
      snapshot.status.stagedOps,
      snapshot.config.enabled,
      snapshot.paused,
      snapshot.status.restoreChecks,
      snapshot.status.gapSummary,
      shares,
      lastDevices?.paired.map(d => [d.deviceId, d.name]),
    ]);
    if (stamp === libraryStamp) return;
    const syncedRows = rows.filter(v => !v.disabled);
    const current = rows.find(v => v.current);
    if (!current) throw Error(t('同步状态不可用'));
    const activeInSync = !current.disabled;
    put('libraries', t('资料库') + ' (' + syncedRows.length + ')');
    const activePanel = el('active-panel') as HTMLDetailsElement;
    activePanel.hidden = !activeInSync;
    const name = current.entry.displayName || current.entry.name;
    if (!libraryStamp && activeInSync) activePanel.open = syncedRows.length === 1;
    put('active', name);
    put('history', t('同步记录'));
    put('summary', current.badge.title);
    el('summary').dataset.state = current.badge.state;
    if (current.badge.tone) el('summary').dataset.tone = current.badge.tone;
    else delete el('summary').dataset.tone;
    const open = new Set(
      [...el('libraryGroups').querySelectorAll<HTMLDetailsElement>('details[open][data-id]')].map(d => d.dataset.id!),
    );
    const focus = document.activeElement instanceof HTMLButtonElement ? document.activeElement : undefined;
    const focused = focus?.closest<HTMLElement>('[data-id]')?.dataset.id;
    el('metrics').dataset.id = current.entry.id;
    if (activeInSync) el('metrics').replaceChildren(detail(current, snapshot));
    else el('metrics').replaceChildren();

    // 按 Syncthing 文件夹组方式归类：未分组('')置顶无标题，其余分组按组名排序并展示组头与数量
    const grouped = new Map<string, LibraryView[]>();
    for (const rowView of syncedRows) {
      const g = (rowView.entry.syncGroup ?? '').trim();
      const bucket = grouped.get(g);
      if (bucket) bucket.push(rowView);
      else grouped.set(g, [rowView]);
    }
    const groupKeys = [...grouped.keys()].sort((a, b) => {
      if (a === '') return -1;
      if (b === '') return 1;
      return a.localeCompare(b);
    });
    const groupsHost = el('libraryGroups');
    const frag = document.createDocumentFragment();
    for (const groupName of groupKeys) {
      const bucket = grouped.get(groupName)!;
      bucket.sort((a, b) => {
        if (a.current !== b.current) return a.current ? -1 : 1;
        return (a.entry.displayName || a.entry.name).localeCompare(b.entry.displayName || b.entry.name);
      });
      if (groupName) {
        const heading = item('h3', groupName, 'sync-group-title');
        if (bucket.length > 1) heading.append(' ', item('span', `(${bucket.length})`));
        frag.append(heading);
      }
      for (const v of bucket) {
        if (v.current) {
          frag.append(activePanel);
          continue;
        }
        const block = item('details', '', 'entry');
        const line = item('summary', '');
        line.append(item('b', v.entry.displayName || v.entry.name), badge(v.badge));
        const body = item('div', '', 'block');
        body.append(detail(v, snapshot));
        block.name = 'sync-libraries';
        block.dataset.id = v.entry.id;
        block.open = open.has(v.entry.id);
        block.append(line, body);
        frag.append(block);
      }
    }
    if (!activeInSync) frag.append(activePanel);
    groupsHost.replaceChildren(frag);
    el('others').hidden = true;
    el('emptyLibraries').hidden = syncedRows.length > 0;
    put('emptyLibraries', t('暂无已加入同步的资料库，点击「添加资料库」选择。'));
    if (focused && focus?.dataset.do) {
      for (const button of el('controls').querySelectorAll<HTMLButtonElement>('button[data-do]')) {
        if (button.dataset.do === focus.dataset.do && button.closest<HTMLElement>('[data-id]')?.dataset.id === focused)
          button.focus({ preventScroll: true });
      }
    }
    el('all').hidden = !snapshot.libraries;
    const participating = rows.filter(row => !row.disabled);
    const allLibPaused = participating.length > 0 && participating.every(row => row.paused);
    const global = el('global') as HTMLButtonElement;
    global.disabled = !participating.length;
    global.textContent = allLibPaused ? t('全部恢复') : t('全部暂停');
    global.onclick = () => {
      void action(async () => {
        const nextAction = allLibPaused ? 'resume' : 'pause';
        for (const row of participating) await bridge.manage({ action: nextAction, libraryId: row.entry.id });
      }, '');
    };
    const rescan = el('rescanAll') as HTMLButtonElement;
    rescan.disabled =
      !!snapshot.paused || !rows.some(v => v.canRescan && !v.disabled && !v.paused && v.badge.state !== 'running');
    rescan.onclick = () => manage({ action: 'rescan' });
    libraryStamp = stamp;
  }
  put('manageLibraries', t('添加资料库'));
  el('manageLibraries').onclick = () => addLibraryModal.open(lastRegistry);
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
