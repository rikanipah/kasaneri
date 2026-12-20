/**
 * 同步分区：设置页里的「同步」这一块。
 * 渲染在 panel.ts（含冲突列表 conflicts.ts），文案表与取值格式化在 labels.ts，页面状态在 panel-state.ts。
 */
export const manifest = {
  id: 'sync',
  title: '同步',
  publicExports: [
    'manifest',
    'renderSync',
    'connectionTest',
    'createConflictManager',
    'SYNC_SETTING_LABELS',
    'formatSyncedSettingValue',
    'SyncPanelState',
  ],
  provides: ['SyncTab'],
  consumes: [],
  emits: ['sync:configured', 'sync:settings-resolved'],
  listens: [],
} as const;

export { connectionTest } from './panel-peers';
export { createConflictManager } from './conflict-manager';
export { renderSync } from './panel';
export { SYNC_SETTING_LABELS, formatSyncedSettingValue } from './labels';

export { SyncPanelState } from './panel-state';
