export const manifest = {
  id: 'sync',
  title: '同步',
  provides: ['SyncTab'],
  consumes: [],
  emits: ['sync:configured', 'sync:settings-resolved'],
  listens: [],
} as const;

export { renderSync } from './panel';
export { SYNC_SETTING_LABELS, formatSyncedSettingValue } from './labels';
