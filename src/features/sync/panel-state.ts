import type { SettingsConflict } from '../../settings/sync';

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
  name = '';
  status: SyncStatus | null = null;
  conflicts: SettingsConflict[] = [];

  applyStatus(state: SyncStatus): void {
    this.status = state;
    this.draft = {
      enabled: state.config.enabled,
      startEnabled: state.config.startEnabled,
      port: state.config.port,
      peers: (state.config.peers || []).map((peer: any) =>
        typeof peer === 'string' ? { name: peer, address: peer } : { name: peer.name || peer.address, address: peer.address }),
    };
    this.hasPassphrase = Boolean(state.hasPassphrase);
    this.name = state.deviceName || '';
  }

  reset(): void {
    this.status = null;
  }
}
