export const manifest = {
  id: 'sync',
  title: '同步',
  publicExports: ["manifest", "renderSync", "SYNC_SETTING_LABELS", "formatSyncedSettingValue", "SyncPanelState"],
  provides: ['SyncTab'],
  consumes: [],
  emits: ['sync:configured', 'sync:settings-resolved'],
  listens: [],
} as const;

export { renderSync } from './panel';
export { SYNC_SETTING_LABELS, formatSyncedSettingValue } from './labels';

export { SyncPanelState } from './panel-state';
