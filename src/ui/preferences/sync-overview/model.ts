/** 将同步快照转换成可展示的资料库状态、近期事件和方向明确的正文速率。 */
import { getLocale, t } from '../../../core/i18n';
import type {
  LibraryEntry,
  LibraryShare,
  LibrarySyncRow,
  PairedDevice,
  SyncRates,
  SyncState,
} from '../../../core/model';
import { clearSyncWarnings, syncConflictCount, syncIndicatorState } from '../sync-indicator';

export type ManagerAction = { action: 'pause' | 'resume' | 'rescan'; libraryId?: string };
export type Status = { state: 'ok' | 'off' | 'running' | 'warning' | 'error'; title: string };
const date = new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'medium' });
export function timestamp(at?: number, fallback = t('尚未检查')) {
  return at && at > 0 && at < 8640000000000000 ? date.format(at) : fallback;
}
export function elapsed(seconds: number) {
  const whole = Math.max(0, Math.trunc(seconds));
  return [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60]
    .map(n => String(n).padStart(2, '0'))
    .join(':');
}
function perSecond(n?: number | null) {
  if (n == null || !Number.isFinite(n) || n < 0) return '—';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MiB/s';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KiB/s';
  return Number(n.toFixed(1)) + ' B/s';
}
export function rates(sample?: SyncRates) {
  return '↓ ' + perSecond(sample?.down) + '   ↑ ' + perSecond(sample?.up);
}
const status = (state: Status['state'], title: string): Status => ({ state, title });
const stale = (at: number, now: number) => !at || now - at >= 600000;

export function libraryRows(snapshot: SyncState, shares: LibraryShare[], now = Date.now()) {
  const rows = new Map(snapshot.libraries?.map(row => [row.libraryId, row]));
  const invites = new Set(shares.filter(s => s.status === 'pending').map(s => s.sharedId));
  const accepted = new Set(shares.filter(s => s.status === 'accepted').map(s => s.sharedId));
  return (entry: LibraryEntry, current: boolean) => {
    const checked = rows.get(entry.id);
    const row = checked?.sharedId === entry.sharedId ? checked : undefined;
    const conflicts = current ? syncConflictCount(snapshot) : row?.conflicts;
    const lastOk = current ? snapshot.status.lastOk : row?.lastOk;
    const paused = row?.paused ?? (row?.phase === 'paused' && !snapshot.paused);
    const pending = invites.has(entry.sharedId) && !accepted.has(entry.sharedId);
    const checks = snapshot.status.restoreChecks;
    const restore = current && checks?.sharedId === entry.sharedId ? checks : undefined;
    const devices = restore
      ? shares.flatMap(s => {
          if (s.sharedId !== entry.sharedId || s.status !== 'accepted' || s.queued) return [];
          const check = restore.peers.find(c => c.deviceId === s.deviceId && c.inviteId === s.inviteId);
          return restore.generation || check ? [{ deviceId: s.deviceId, check }] : [];
        })
      : [];
    let badge = libraryStatus({ snapshot, row, current, entry, conflicts, pending, now });
    if (badge.state !== 'off' && badge.state !== 'running') {
      if (devices.some(d => d.check?.matched === false)) badge = status('warning', t('部分设备的恢复记录不同'));
      else if (badge.state === 'ok' && devices.some(d => !d.check)) badge = status('warning', t('待核对恢复记录'));
    }
    return {
      entry,
      current,
      badge,
      restoreDevices: devices,
      lastOk,
      conflicts,
      paused: !!paused,
      canRescan: row?.canRescan ?? false,
      ready: !!row,
      disabled: entry.syncEnabled === false,
      globalPause: !!snapshot.paused,
      error: row?.phase === 'failed' || row?.phase === 'offline' ? row.error : undefined,
    };
  };
}
export type LibraryView = ReturnType<ReturnType<typeof libraryRows>>;
function libraryStatus({
  snapshot,
  row,
  current,
  entry,
  conflicts,
  pending,
  now,
}: {
  snapshot: SyncState;
  row?: LibrarySyncRow;
  current: boolean;
  entry: LibraryEntry;
  conflicts?: number;
  pending: boolean;
  now: number;
}): Status {
  if (entry.syncEnabled === false) return status('off', t('已关闭同步'));
  if (snapshot.paused || row?.paused || row?.phase === 'paused') return status('off', t('已暂停'));
  if (row?.phase === 'disabled' || (current && !snapshot.config.enabled)) return status('off', t('同步已停用'));
  if (row?.phase === 'syncing' || (current && snapshot.status.running)) return status('running', t('正在同步…'));
  if (row?.phase === 'offline') return status('warning', t('离线'));
  if (row?.phase === 'failed') return status('error', t('同步失败'));
  if (pending) return status('warning', t('等待确认'));
  if (current) {
    if (!snapshot.config.peers.length) return status('off', t('未配置对端'));
    if (row?.phase !== 'pending' || snapshot.status.error || snapshot.status.pendingPush || conflicts)
      return syncIndicatorState(snapshot, now);
  }
  if (!current && row?.phase === 'complete' && !stale(row.lastOk ?? 0, now)) {
    const reasons = row.clearCountsUnknown ? [t('同步状态不可用')] : clearSyncWarnings(row);
    if (reasons.length) {
      if (conflicts) reasons.unshift(t('{0} 项冲突待处理', String(conflicts)));
      return status('warning', t('同步未完全完成：{0}', reasons.join('；')));
    }
  }
  if (conflicts) return status('warning', t('{0} 项冲突待处理', conflicts));
  if (row?.phase === 'complete')
    return stale(row.lastOk ?? 0, now) ? status('warning', t('尚未确认连接')) : status('ok', t('同步已完成'));
  if (!current && row?.phase === 'pending' && row.canRescan === false) return status('off', t('等待可用的共享'));
  return status('off', row ? t('等待同步') : t('未打开'));
}

export function deviceStatus(
  state: SyncState,
  device: PairedDevice,
  now = Date.now(),
  byAddress = new Map(state.status.peers?.map(peer => [peer.address, peer])),
) {
  if (device.paused || state.paused) return status('off', getLocale() === 'en' ? 'Paused' : t('已暂停'));
  if ((device.traffic?.down ?? 0) > 0 || (device.traffic?.up ?? 0) > 0) return status('running', t('同步中'));
  if (state.status.running && state.status.activePeer && device.addresses.includes(state.status.activePeer))
    return status('running', t('同步中'));
  let result: NonNullable<SyncState['status']['peers']>[number] | undefined;
  for (const address of device.addresses) {
    const next = byAddress.get(address);
    if (next && next.at >= (device.verifiedAt || 0) && (!result || next.at >= result.at)) result = next;
  }
  if (!result || stale(result.at, now)) return status('off', t('未连接'));
  return result.ok ? status('ok', t('已连接')) : status('warning', t('未连接'));
}

export function deviceSyncDetail(
  state: SyncState,
  device: PairedDevice,
  now = Date.now(),
  byAddress = new Map(state.status.peers?.map(peer => [peer.address, peer])),
) {
  if (device.paused || state.paused) return getLocale() === 'en' ? 'Paused' : t('已暂停');
  if ((device.traffic?.down ?? 0) > 0 || (device.traffic?.up ?? 0) > 0) return t('同步中');
  if (state.status.running && state.status.activePeer && device.addresses.includes(state.status.activePeer))
    return t('同步中');
  let result: NonNullable<SyncState['status']['peers']>[number] | undefined;
  for (const address of device.addresses) {
    const next = byAddress.get(address);
    if (next && next.at >= (device.verifiedAt || 0) && (!result || next.at >= result.at)) result = next;
  }
  if (!result || stale(result.at, now)) return t('尚未检查');
  return result.ok ? t('最近连接成功') : t('最近连接失败');
}

export function eventRows(snapshot: SyncState, changesOnly: boolean) {
  const log = snapshot.status.logs ?? snapshot.logs ?? [];
  return log.slice(0, 30).filter(e => !changesOnly || e.ok);
}

/** 轮询最多保留一轮正在进行和一次补刷；写操作开始时，之前的读结果不再允许落屏。 */
export function createRefresh<T>(
  read: () => Promise<T>,
  render: (data: T) => void,
  report: () => void,
  visible: () => boolean,
) {
  let version = 0,
    running = false,
    rerun = false,
    writing = false;
  async function refresh() {
    if (writing || !visible()) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      do {
        rerun = false;
        const before = version;
        try {
          const data = await read();
          if (before === version && visible()) render(data);
        } catch {
          if (before === version && visible()) report();
        }
      } while (rerun && !writing && visible());
    } finally {
      running = false;
    }
  }
  async function change(run: () => Promise<unknown>) {
    if (writing) return false;
    writing = true;
    version++;
    try {
      await run();
      return true;
    } finally {
      writing = false;
      void refresh();
    }
  }
  return { refresh, change };
}
