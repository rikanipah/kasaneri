import type { SettingsConflict } from '../../core/model';

/** 同步页自己持有的状态：草稿、最近一次状态、口令与设备名、待处理冲突。 */
export type SyncDraft = {
  enabled: boolean;
  startEnabled: boolean;
  port: number;
  peers: Array<{ name: string; address: string }>;
};

export type SyncStatus = Awaited<ReturnType<typeof window.reading.syncStatus>>;

export class SyncPanelState {
  draft: SyncDraft = { enabled: true, startEnabled: true, port: 38641, peers: [] };
  hasPassphrase = false;
  passphrase = '';
  name = '';
  status: SyncStatus | null = null;
  conflicts: SettingsConflict[] = [];

  applyStatus(state: SyncStatus): void {
    this.status = state;
    this.draft = {
      enabled: state.config.enabled,
      startEnabled: state.config.startEnabled,
      port: state.config.port,
      peers: (state.config.peers || []).map((peer: string | { name?: string; address: string }) =>
        typeof peer === 'string'
          ? { name: peer, address: peer }
          : { name: peer.name || peer.address, address: peer.address },
      ),
    };
    this.hasPassphrase = Boolean(state.hasPassphrase);
    this.passphrase = typeof state.passphrase === 'string' ? state.passphrase : '';
    this.name = state.deviceName || '';
  }

  reset(): void {
    this.status = null;
  }
}
