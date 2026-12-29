/** 全局设置整套 43 键快照的类型与结构判定，供桌面同步薄适配复用。 */
import type { SettingsSnapshot } from '../core/models';
import { SYNC_SETTING_KEYS, type StudySettings } from './index';

export const GLOBAL_SETTINGS_KEY = 'globalSettings';

export type WholeSettingsVersion = Pick<SettingsSnapshot, 'key' | 'updatedAt' | 'deviceId' | 'valueHash' | 'ancestors'>;
export type WholeSettingsSnapshot = {
  schema: 1;
  sourceDeviceId: string;
  values: Pick<StudySettings, (typeof SYNC_SETTING_KEYS)[number]>;
  versions: WholeSettingsVersion[];
  version: string;
};

type WholeSnapshotShape = {
  schema?: unknown;
  sourceDeviceId?: unknown;
  values?: unknown;
  versions?: unknown;
  version?: unknown;
};

export function isWholeSettingsSnapshot(value: unknown): value is WholeSettingsSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as WholeSnapshotShape;
  return (
    item.schema === 1 &&
    typeof item.sourceDeviceId === 'string' &&
    !!item.values &&
    typeof item.values === 'object' &&
    !Array.isArray(item.values) &&
    Array.isArray(item.versions) &&
    typeof item.version === 'string'
  );
}
