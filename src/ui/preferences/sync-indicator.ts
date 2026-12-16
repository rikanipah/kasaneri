import { hasPeerBuildMismatch, type LooseBuildIdentity } from '../../core/build-identity';
import { t } from '../../core/i18n';
import type { SyncPendingItem } from '../../core/model';

/**
 * 侧栏「设置」按钮上方的小圆点：
 * - 绿（ok）：已连接且全部同步完成（0 冲突、0 待写回、无未连上的对端、无版本不一致、无报错）；
 * - 黄（running / warning）：正在同步、有待推本地改动、有冲突（内容/排程/结构/设置）、或未完全同步（待写回/部分对端未连上/版本不一致）；
 * - 红（error）：未连接或同步失败；
 * - 灰（off）：同步已停用或未配置对端。
 * 点击打开独立同步管理窗口。
 */
export type SyncStatusSnapshot = {
  status: {
    error?: string;
    lastOk?: number;
    lastCheck?: number;
    running?: boolean;
    pendingPush?: boolean;
    connected?: boolean;
    okPeers?: number;
    failedPeers?: number;
    conflicts?: number;
    contentConflicts?: number;
    structureConflicts?: number;
    settingsConflicts?: number;
    pendingItems?: SyncPendingItem[];

    dirtyContent?: number;
    stagedOps?: number;
    clearPending?: number;
    clearDisputes?: number;
    clearRatings?: number;
    contentPending?: number;
    version?: string;
    build?: LooseBuildIdentity | null;
    peerVersions?: Record<string, string>;
    peerBuilds?: Record<string, LooseBuildIdentity | undefined>;
    lastCycle?: { failed?: number };
  };
  config: { enabled: boolean; peers: Array<{ name: string; address: string }> };
  librarySyncEnabled?: boolean;
  settingsConflicts?: number;
};

export type SyncIndicatorDeps = {
  read: () => Promise<SyncStatusSnapshot>;
  openManager: () => void;
  notify: (text: string) => void;
};

const STALE_MS = 10 * 60 * 1000;

const POLL_MS = 5000;

function clock(time: number): string {
  const date = new Date(time);
  return [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
}

function isStructurePending(item: SyncPendingItem): boolean {
  return (
    item.reason === 'children' || item.reason === 'structure' || item.reason === 'cycle' || item.reason === 'restore'
  );
}

export function syncConflictCount(
  snapshot: SyncStatusSnapshot,
  structureCount = snapshot.status.structureConflicts ??
    snapshot.status.pendingItems?.filter(isStructurePending).length ??
    0,
): number {
  const { status } = snapshot;
  return (
    (Number(status.conflicts) || 0) +
    (Number(status.contentConflicts) || 0) +
    (Number(status.settingsConflicts ?? snapshot.settingsConflicts) || 0) +
    structureCount
  );
}

export type SyncIndicatorState = { state: 'ok' | 'running' | 'warning' | 'error' | 'off'; title: string };

export function clearSyncWarnings(
  status: Pick<SyncStatusSnapshot['status'], 'clearPending' | 'clearDisputes' | 'clearRatings'>,
) {
  const reasons: string[] = [];
  if (status?.clearPending) reasons.push(t('{0} 项清除或评价仍在等待两端记录匹配', String(status.clearPending)));
  if (status?.clearDisputes) reasons.push(t('{0} 项清除或裁决有分歧，已保留本机记录', String(status.clearDisputes)));
  if (status?.clearRatings)
    reasons.push(t('{0} 条离线复习评价与清除记录有冲突，已暂停写入', String(status.clearRatings)));
  return reasons;
}

export function syncIndicatorState(snapshot: SyncStatusSnapshot, now = Date.now()): SyncIndicatorState {
  const { status, config } = snapshot;
  const peers = config?.peers?.length ?? 0;
  const lastOk = Number(status?.lastOk || 0);
  const error = String(status?.error || '').trim();
  const okPeers = Number(status?.okPeers || 0);
  const failedPeers = Number(status?.failedPeers || 0);
  const recentCheck = Number(status?.lastCheck || 0) > 0 && now - Number(status?.lastCheck) < STALE_MS;

  if (snapshot.librarySyncEnabled === false) return { state: 'off', title: t('当前资料库未启用同步') };
  if (!config?.enabled || !peers) return { state: 'off', title: t('同步已停用') };
  if (status?.running) return { state: 'running', title: t('正在同步…') };
  if (status?.pendingPush) return { state: 'running', title: t('有本地改动待同步…') };

  if (okPeers > 0 && recentCheck) {
    const pendingItems = Array.isArray(status?.pendingItems) ? status.pendingItems : [];
    const structureCount = status.structureConflicts ?? pendingItems.filter(isStructurePending).length;

    const contentPending = Number(status?.contentPending);
    const waitingCount = Number.isFinite(contentPending)
      ? Math.max(0, contentPending - structureCount)
      : pendingItems.filter(item => !isStructurePending(item)).length;
    const dirtyContent = Number(status?.dirtyContent) || 0;
    const stagedOps = Number(status?.stagedOps) || 0;
    const conflictTotal = syncConflictCount(snapshot, structureCount);
    const versionMismatch = hasPeerBuildMismatch(
      String(status?.version || ''),
      status?.build,
      status?.peerVersions,
      status?.peerBuilds,
    );

    const reasons: string[] = [];
    if (conflictTotal > 0) reasons.push(t('{0} 项冲突待处理', String(conflictTotal)));
    if (waitingCount > 0) reasons.push(t('{0} 张卡片待写回', String(waitingCount)));
    if (dirtyContent > 0) reasons.push(t('{0} 项本地改动待同步', String(dirtyContent)));
    reasons.push(...clearSyncWarnings(status));
    if (stagedOps > 0) reasons.push(t('{0} 条暂存操作待重放', String(stagedOps)));
    if (failedPeers > 0) reasons.push(t('{0} 台对端未连上', String(failedPeers)));
    if (versionMismatch) reasons.push(t('两端版本不一致'));
    if (error) reasons.push(error);

    if (reasons.length > 0) {
      return {
        state: 'warning',
        title: t('同步未完全完成：{0}', reasons.join('；')),
      };
    }
    return {
      state: 'ok',
      title: lastOk ? t('同步已完成（最后同步 {0}）', clock(lastOk)) : t('同步已完成'),
    };
  }

  if (!lastOk) return { state: 'error', title: error ? t('同步未连接：{0}', error) : t('同步未连接') };
  return {
    state: 'error',
    title: error
      ? t('同步未连接：{0}', error)
      : t('同步超过 {0} 分钟未连接', String(Math.round((now - lastOk) / 60000))),
  };
}

export function mountSyncIndicator(deps: SyncIndicatorDeps): void {
  const button = document.getElementById('sync-indicator') as HTMLButtonElement | null;
  if (!button) return;
  let warned = false;

  const paint = (snapshot: SyncStatusSnapshot) => {
    const { state, title } = syncIndicatorState(snapshot);
    button.dataset.state = state;
    button.title = t('同步管理') + ' · ' + title;
    button.setAttribute('aria-label', button.title);

    if (!warned && state === 'error') {
      warned = true;
      window.setTimeout(() => {
        if (button.dataset.state !== 'error') return;
        deps.notify(button.title);
      }, 30000);
    }
  };

  const refresh = () => {
    void deps
      .read()
      .then(paint)
      .catch(() => {});
  };
  button.addEventListener('click', deps.openManager);
  refresh();
  window.setInterval(refresh, POLL_MS);
  window.addEventListener('focus', refresh);
}
