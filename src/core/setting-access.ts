/** 窗口只读写界面偏好和卡片视图。备份与同步配置由主进程单独调用。 */
const preferences = [
  'archiveDayStartMinutes',
  'snapshotHours',
  'archiveDays',
  'protectionCount',
  'browserFilterLayout',
  'browserSplit',
  'browserEditorWidth',
  'browserColumns',
  'browserColumnWidths',
  'contextMenuLayouts',
  'defaultTopicFolder',
  'diaryFolder',
  'directoryCollapsed',
  'fontSize',
  'sidebarWidth',
  'lastNode',
  'directoryTypes',
] as const;
const prefixes = ['cardReadingPoints:', 'cardViewState:', 'highlights:', 'cardSplit:'] as const;
type WindowKey = (typeof preferences)[number] | `${(typeof prefixes)[number]}${string}`;
export type WorkerWriteKey = WindowKey | `syncResolution:${string}` | 'backupSettings' | 'syncSettings';
export type WorkerReadKey = WorkerWriteKey | 'syncDeviceName' | 'syncSecret';

export function isWindowSetting(key: unknown): key is WindowKey {
  return (
    typeof key === 'string' &&
    /^[A-Za-z0-9:._-]{1,160}$/u.test(key) &&
    (preferences.some(value => value === key) ||
      prefixes.some(prefix => key.startsWith(prefix) && key.length > prefix.length))
  );
}

export function isWorkerSettingWrite(key: unknown): key is WorkerWriteKey {
  // 保留旧版内部裁决记录。窗口只能使用专门的冲突处理动作。
  return (
    isWindowSetting(key) ||
    key === 'backupSettings' ||
    key === 'syncSettings' ||
    (typeof key === 'string' && key.length <= 160 && /^syncResolution:[A-Za-z0-9:._-]+$/u.test(key))
  );
}

export function isWorkerSettingRead(key: unknown): key is WorkerReadKey {
  return isWorkerSettingWrite(key) || key === 'syncDeviceName' || key === 'syncSecret';
}

export const defaultArchiveDayStart = 0;
export function validArchiveDayStart(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 1440;
}

export const retentionLimits = {
  snapshotHours: [24, 87600],
  archiveDays: [7, 3650],
  protectionCount: [3, 1000],
} as const;
export function retentionValue(key: keyof typeof retentionLimits, value: unknown) {
  const [fallback, max] = retentionLimits[key];
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max ? value : fallback;
}
