/** 同步面板的诊断详情、Hero 状态总览、设备连接状态与日志复制渲染。 */
import { hasPeerBuildMismatch } from '../../core/build-identity';
import { getLocale, t } from '../../core/i18n';
import type { SyncPanelState, SyncStatus } from './panel-state';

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

export interface SyncStatusViewCtx {
  readonly state: SyncPanelState;
  readonly heroDot: HTMLSpanElement;
  readonly heroTitle: HTMLElement;
  readonly heroMeta: HTMLDivElement;
  readonly syncNowButton: HTMLButtonElement;
  readonly fullSyncButton: HTMLButtonElement;
  readonly status: HTMLDivElement;
  getEnableInput(): HTMLInputElement | null;
  renderPending(items: NonNullable<SyncStatus['status']['pendingItems']>): void;
  ago(time: number): string;
}

export function renderSyncStatus(ctx: SyncStatusViewCtx, next: SyncStatus): void {
  const { state, heroDot, heroTitle, heroMeta, syncNowButton, fullSyncButton, status, ago } = ctx;
  state.status = next;
  ctx.renderPending(next.status.pendingItems ?? []);
  const enableInput = ctx.getEnableInput();
  if (enableInput) enableInput.checked = !!next.config.enabled;

  const libEnabled = next.librarySyncEnabled !== false;
  const enabled = !!next.config.enabled;
  const peers = next.config.peers || [];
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

  const syncState = next.status as typeof next.status & {
    peers?: Array<{ address: string; ok: boolean; at: number; message?: string }>;
    activePeer?: string;
  };
  const peerVersions = syncState.peerVersions || {};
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

  const logsAll = next.status.logs || [];
  const results = syncState.peers || [];
  for (const peer of peers) {
    const result = results.find(item => item.address === peer.address);
    const fallback = logsAll.find(entry => entry.peer === peer.address);
    const active = syncState.activePeer === peer.address;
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

  const logs = (next.status.logs || []).slice(0, 10);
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
}
