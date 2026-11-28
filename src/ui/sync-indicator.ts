import { t } from '../core/i18n';

export type SyncStatusSnapshot = {
  status: { error?: string; lastOk?: number; lastCheck?: number; running?: boolean; connected?: boolean; okPeers?: number; failedPeers?: number; lastCycle?: { failed?: number } };
  config: { enabled: boolean; peers: Array<{ name: string; address: string }> };
};

export type SyncIndicatorDeps = {
  read: () => Promise<SyncStatusSnapshot>;
  openSettings: () => void;
  notify: (text: string) => void;
};

const STALE_MS = 10 * 60 * 1000;
const POLL_MS = 5000;

function clock(time: number): string {
  const date = new Date(time);
  return [date.getHours(), date.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
}

export type SyncIndicatorState = { state: 'ok' | 'running' | 'error' | 'off'; title: string };

export function syncIndicatorState(snapshot: SyncStatusSnapshot, now = Date.now()): SyncIndicatorState {
  const { status, config } = snapshot;
  const peers = config?.peers?.length ?? 0;
  const lastOk = Number(status?.lastOk || 0);
  const error = String(status?.error || '');
  const okPeers = Number(status?.okPeers || 0);
  const failedPeers = Number(status?.failedPeers || 0);
  const recentCheck = Number(status?.lastCheck || 0) > 0 && now - Number(status?.lastCheck) < STALE_MS;
  if (!config?.enabled || !peers) return { state: 'off', title: t('同步已停用') };
  if (status?.running) return { state: 'running', title: t('正在同步…') };
  if (okPeers > 0 && recentCheck) {
    return {
      state: 'ok',
      title: failedPeers > 0
        ? t('同步正常（最后成功 {0}），{1} 个地址未连上', clock(lastOk), String(failedPeers))
        : t('同步正常（最后成功 {0}）', clock(lastOk)),
    };
  }
  if (!lastOk) return { state: 'error', title: error ? t('同步失败：{0}', error) : t('同步还没成功过') };
  return {
    state: 'error',
    title: error ? t('同步失败：{0}', error) : t('同步超过 {0} 分钟没有成功', String(Math.round((now - lastOk) / 60000))),
  };
}

export function mountSyncIndicator(deps: SyncIndicatorDeps): void {
  const button = document.getElementById('sync-indicator') as HTMLButtonElement | null;
  if (!button) return;
  let warned = false;

  const paint = (snapshot: SyncStatusSnapshot) => {
    const { state, title } = syncIndicatorState(snapshot);
    button.dataset.state = state;
    button.title = title;
    button.setAttribute('aria-label', title);
    if (!warned && state === 'error') {
      warned = true;
      window.setTimeout(() => {
        if (button.dataset.state !== 'error') return;
        deps.notify(button.title);
      }, 30000);
    }
  };

  const refresh = () => {
    void deps.read().then(paint).catch(() => {});
  };
  button.addEventListener('click', () => deps.openSettings());
  refresh();
  window.setInterval(refresh, POLL_MS);
  window.addEventListener('focus', refresh);
}
