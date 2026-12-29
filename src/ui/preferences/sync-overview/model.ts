/** 将同步快照转换成可展示的资料库状态、近期事件和方向明确的正文速率。 */
import { getLocale, t } from '../../../core/i18n';
import type {
  LibraryEntry,
  LibraryShare,
  LibrarySyncRow,
  PairedDevice,
  SyncGapDevice,
  SyncGapSummary,
  SyncRates,
  SyncState,
} from '../../../core/model';
import { clearSyncWarnings, syncConflictCount, syncIndicatorState } from '../sync-indicator';

export type ManagerAction = { action: 'pause' | 'resume' | 'rescan'; libraryId?: string };
export type StatusTone = 'success' | 'default' | 'primary' | 'info' | 'warning' | 'danger';
export type Status = { state: 'ok' | 'off' | 'running' | 'warning' | 'error'; title: string; tone?: StatusTone };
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
const status = (state: Status['state'], title: string, tone?: StatusTone): Status =>
  tone ? { state, title, tone } : { state, title };
const stale = (at: number, now: number) => !at || now - at >= 600000;
const knownCount = (n?: number) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
/** 本机完整性证据：本机待发/待写回计数已核实，且待写回对象计数完整。未知不能折零。 */
function localCountsKnown(snapshot: SyncState) {
  const status = snapshot.status;
  const pendingCounts = status.pendingCounts;
  return (
    status.pendingCountsKnown === true &&
    !!pendingCounts &&
    [pendingCounts.structure, pendingCounts.entries, pendingCounts.waiting, pendingCounts.listedStructure].every(
      knownCount,
    )
  );
}
/** 当前库“最新”只认本机完整证据；冲突优先 warning，未知计数显示待核对。 */
function currentLibraryStatus(snapshot: SyncState, conflicts: number | undefined, now: number): Status {
  const indicator = syncIndicatorState(snapshot, now);
  if (conflicts)
    return indicator.state === 'warning' ? indicator : status('warning', t('{0} 项冲突待处理', String(conflicts)));
  if (indicator.state === 'ok' && !localCountsKnown(snapshot)) return status('warning', t('待核对'));
  return indicator;
}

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
    const conflictNote = conflicts ? ' · ' + t('{0} 项冲突待处理', String(conflicts)) : '';
    if (row?.phase === 'paused' && row.error) badge = status('warning', t('部分设备的恢复记录不同') + conflictNote);
    else if (badge.state !== 'off' && badge.state !== 'running') {
      if (devices.some(d => d.check?.matched === false))
        badge = status('warning', t('部分设备的恢复记录不同') + conflictNote);
      else if (badge.state === 'ok' && devices.some(d => !d.check)) badge = status('warning', t('待核对恢复记录'));
    }
    return {
      entry,
      current,
      badge,
      restoreDevices: devices,
      lastOk,
      lastOkPeer: current ? snapshot.status.lastOkPeer : row?.lastOkPeer,
      syncStep: current ? snapshot.status.syncStep : row?.syncStep,
      conflicts,
      paused: !!paused,
      canRescan: row?.canRescan ?? false,
      ready: !!row,
      disabled: entry.syncEnabled === false,
      globalPause: !!snapshot.paused,
      error:
        row?.phase === 'failed' || (row?.phase === 'offline' && row.error !== t('离线')) || row?.phase === 'paused'
          ? row.error
          : undefined,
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
  if (row?.phase === 'disabled' || (current && !snapshot.config.enabled)) return status('off', t('同步已停用'));
  if (snapshot.paused || row?.paused || row?.phase === 'paused') return status('off', t('已暂停'));
  if (row?.transfers || (current && snapshot.status.transfers)) return status('running', t('同步中'));
  const complete = current && localCountsKnown(snapshot) && snapshot.status.pendingCount === 0 &&
    !snapshot.status.error && !snapshot.status.pendingPush && !conflicts &&
    !Number(snapshot.status.dirtyContent || 0) && !Number(snapshot.status.stagedOps || 0) && !Number(snapshot.status.contentPending || 0);
  if (
    row?.phase === 'syncing' ||
    row?.incomingChecks ||
    (current && (snapshot.status.running || snapshot.status.incomingChecks))
  )
    if (!complete) return status('running', t('检查中'));
  if (row?.phase === 'offline') return status('warning', t('离线'));
  if (row?.phase === 'failed') return status('error', t('同步失败'));
  if (pending) return status('warning', t('等待确认'));
  if (current) {
    if (!snapshot.config.peers.length) return status('off', t('未配置对端'), 'info');
    if (row?.phase !== 'pending' || snapshot.status.error || snapshot.status.pendingPush || conflicts)
      return currentLibraryStatus(snapshot, conflicts, now);
  }
  if (!current && row?.phase === 'complete' && !stale(row.lastOk ?? 0, now)) {
    const reasons = row.clearCountsUnknown ? [t('同步状态不可用')] : clearSyncWarnings(row);
    if (reasons.length) {
      if (conflicts) reasons.unshift(t('{0} 项冲突待处理', String(conflicts)));
      return status('warning', t('同步未完全完成：{0}', reasons.join('；')));
    }
  }
  if (conflicts) return status('warning', t('{0} 项冲突待处理', conflicts));
  if (row?.phase === 'complete') {
    if (stale(row.lastOk ?? 0, now)) return status('warning', t('尚未确认连接'));
    return row.pendingCount === 0 ? status('ok', t('已同步')) : status('warning', t('待核对'));
  }
  if (!current && row?.phase === 'pending' && row.canRescan === false)
    return status('off', t('等待可用的共享'), 'info');
  return status('off', row ? t('等待同步') : t('未打开'), 'info');
}

function latestDeviceResult(
  device: PairedDevice,
  byAddress: Map<string, NonNullable<SyncState['status']['peers']>[number]>,
): { ok: boolean; at: number; message?: string } | undefined {
  let result: { ok: boolean; at: number; message?: string } | undefined;
  for (const address of device.addresses) {
    const next = byAddress.get(address);
    if (next && next.at >= (device.verifiedAt || 0) && (!result || next.at >= result.at)) {
      result = { ok: next.ok, at: next.at, message: next.message };
    }
  }
  const probes = device.probes;
  if (probes?.length) {
    const okProbe = probes.filter(p => p.ok).sort((a, b) => b.at - a.at)[0];
    const latestProbe = okProbe ?? [...probes].sort((a, b) => b.at - a.at)[0];
    if (latestProbe && (!result || latestProbe.at >= result.at)) {
      result = { ok: latestProbe.ok, at: latestProbe.at, message: latestProbe.message };
    }
  }
  return result;
}

/** 同步握手失败不等于设备离线：只有网络不可达或超时才判未连接。 */
const networkFailure = (message?: string) =>
  /ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|ECONNRESET|ENETUNREACH|fetch failed|连接被拒绝|连接超时|This operation was aborted|对端暂时不可达|未连接|连接失败/i.test(message || '');

export function deviceStatus(
  state: SyncState,
  device: PairedDevice,
  now = Date.now(),
  byAddress = new Map(state.status.peers?.map(peer => [peer.address, peer])),
) {
  if (device.paused || state.paused) return status('off', getLocale() === 'en' ? 'Paused' : t('已暂停'));
  if (state.status.running && state.status.activePeer && device.addresses.includes(state.status.activePeer))
    return status('ok', t('已连接'));
  const result = latestDeviceResult(device, byAddress);
  if (device.probing && (!result || stale(result.at, now))) return status('running', t('检测中'));
  if (!result || stale(result.at, now)) return status('off', t('未连接'), 'info');
  return result.ok || (result.message && !networkFailure(result.message)) ? status('ok', t('已连接')) : status('warning', t('未连接'), 'info');
}

export function deviceSyncDetail(
  state: SyncState,
  device: PairedDevice,
  now = Date.now(),
  byAddress = new Map(state.status.peers?.map(peer => [peer.address, peer])),
) {
  if (device.paused || state.paused) return getLocale() === 'en' ? 'Paused' : t('已暂停');
  if (state.status.running && state.status.activePeer && device.addresses.includes(state.status.activePeer))
    return state.status.transfers ? t('同步中') : t('检查中');
  const result = latestDeviceResult(device, byAddress);
  if (!result || stale(result.at, now)) return t('未知');
  return result.ok ? t('最近连接成功') : t('最近连接失败');
}

export function eventRows(snapshot: SyncState, changesOnly: boolean) {
  const log = snapshot.status.logs ?? snapshot.logs ?? [];
  return log.slice(0, 30).filter(e => !changesOnly || e.ok);
}

export type GapDetailRow = { label: string; value: string };
const gapCount = (value: unknown): string =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? String(value) : t('未知');
const gapDeviceUnknown = (device: SyncGapDevice) =>
  device.unknown ||
  !device.comparable ||
  !(
    typeof device.pendingSend === 'number' &&
    Number.isFinite(device.pendingSend) &&
    device.pendingSend >= 0 &&
    typeof device.pendingReceive === 'number' &&
    Number.isFinite(device.pendingReceive) &&
    device.pendingReceive >= 0 &&
    typeof device.pendingApply === 'number' &&
    Number.isFinite(device.pendingApply) &&
    device.pendingApply >= 0
  );
const GAP_DEVICE_LABEL = '待发送 / 待接收 / 待应用';
export type GapRowOptions = {
  conflicts?: number;
  error?: string;
  offline?: (deviceId: string) => boolean;
};
/** 本机「最新」只在有有效索引、无冲突无错误且无待接收/待应用时显示；待发送不取消最新。 */
function gapLocalValue(summary: SyncGapSummary, options?: GapRowOptions): string {
  const localKnown = typeof summary.localIndexId === 'string' && summary.localIndexId.length > 0;
  if (!localKnown) return t('待核对');
  const conflicts = Number(options?.conflicts) || 0;
  if (conflicts > 0) return t('{0} 项冲突待处理', String(conflicts));
  if (String(options?.error ?? '').trim()) return t('待核对');
  const totals = summary.totals;
  const pendingReceive = typeof totals.pendingReceive === 'number' && Number.isFinite(totals.pendingReceive) ? totals.pendingReceive : 0;
  const pendingApply = typeof totals.pendingApply === 'number' && Number.isFinite(totals.pendingApply) ? totals.pendingApply : 0;
  if (pendingReceive > 0 || pendingApply > 0) return t('待同步');
  return '最新';
}
/** 运行态差距摘要转展示行：本机「最新」与待发送并存；离线保留上次差额并带核对时间；未知不折零。 */
export function gapSummaryRows(
  summary: SyncGapSummary | undefined,
  nameOf: (deviceId: string) => string,
  options?: GapRowOptions,
): GapDetailRow[] {
  if (!summary || !summary.totals || !Array.isArray(summary.devices)) return [];
  const totals = summary.totals;
  const rows: GapDetailRow[] = [
    { label: t('本机'), value: gapLocalValue(summary, options) },
    { label: '待发送', value: gapCount(totals.pendingSend) },
    { label: '待接收', value: gapCount(totals.pendingReceive) },
    { label: '待应用', value: gapCount(totals.pendingApply) },
    { label: '并集总数', value: gapCount(totals.totalUnion) },
    {
      label: '未知设备',
      value:
        typeof totals.unknownDevices === 'number' &&
        Number.isFinite(totals.unknownDevices) &&
        totals.unknownDevices >= 0
          ? `${totals.unknownDevices} 台`
          : t('未知'),
    },
  ];
  if (
    typeof totals.unfinishedDevices === 'number' &&
    Number.isFinite(totals.unfinishedDevices) &&
    totals.unfinishedDevices > 0
  ) {
    rows.push({ label: '未同步完成设备', value: `${totals.unfinishedDevices} 台` });
  }
  for (const device of summary.devices) {
    const unknown = gapDeviceUnknown(device);
    const at = (device as { at?: unknown }).at;
    const checkTime =
      options?.offline?.(device.deviceId) && typeof at === 'number' && Number.isFinite(at) && at > 0
        ? ' · ' + timestamp(at)
        : '';
    rows.push({
      label: nameOf(device.deviceId) + ' · ' + GAP_DEVICE_LABEL,
      value: unknown
        ? t('待核对') + ' / ' + t('未知')
        : `${device.pendingSend} / ${device.pendingReceive} / ${device.pendingApply}${checkTime}`,
    });
  }
  return rows;
}
/** 旧数据无 gapSummary 时回退在线探测：无有效探测或超过 10 分钟显示未知，不误报零。 */
export function probeGapRow(device: Pick<PairedDevice, 'name' | 'probes'>, now = Date.now()): GapDetailRow {
  const probe = (device.probes ?? [])
    .filter(x => x.ok && Number.isSafeInteger(x.pendingSend) && Number.isSafeInteger(x.pendingApply))
    .sort((a, b) => b.at - a.at)[0];
  return {
    label: device.name + ' · ' + t('待发送 / 待应用'),
    value:
      probe && now - probe.at < 600000
        ? `${probe.pendingSend} / ${probe.pendingApply} · ${timestamp(probe.at)}`
        : t('未知'),
  };
}
/** 资料库明细的差距行：优先消费 gapSummary，缺失或不属于本库时回退旧探测展示。 */
export function libraryGapRows(
  snapshot: SyncState,
  sharedId: string,
  devices: Array<Pick<PairedDevice, 'deviceId' | 'name' | 'probes'>>,
  now = Date.now(),
): GapDetailRow[] {
  const summary = snapshot.status.gapSummary;
  if (summary && summary.sharedId === sharedId) {
    const names = new Map(devices.map(d => [d.deviceId, d.name]));
    const byDevice = new Map(devices.map(d => [d.deviceId, d]));
    const offline = (deviceId: string) => {
      const device = byDevice.get(deviceId);
      if (!device) return false;
      const partial = device as Partial<PairedDevice>;
      if (!Array.isArray(partial.addresses)) return false;
      if (partial.paused || snapshot.paused) return false;
      const state = deviceStatus(snapshot, partial as PairedDevice, now);
      return state.state === 'off' || state.state === 'warning';
    };
    return gapSummaryRows(summary, id => names.get(id) ?? id, {
      conflicts: syncConflictCount(snapshot),
      error: snapshot.status.error,
      offline,
    });
  }
  return devices.map(device => probeGapRow(device, now));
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
