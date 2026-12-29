/** 同步冲突按第 9.6 节裁决对象计数：内容/排程按卡，结构按分区，设置按全局与各牌组；四类独立不互相去重。 */
import type { PendingCounts, SettingsConflict, SyncConflictItem } from './model';

export type ConflictObjectCounts = {
  content: number;
  structure: number;
  schedule: number;
  settings: number;
  total: number;
};

type RustDomainModule = {
  callRustDomain: <T>(op: string, args?: object) => T;
};

/** 延迟加载共享 Rust 领域入口，避免模块顶层加载原生依赖；判定与计数口径全部在 kn-sync conflict_counts。 */
function callRust<T>(op: string, args: object): T {
  const core = require('./rust-core') as RustDomainModule;
  return core.callRustDomain<T>(op, args);
}

export function isStructurePending(item: { reason?: unknown }): boolean {
  return callRust<boolean>('isSyncStructurePending', { reason: item?.reason ?? null });
}

export function countScheduleConflicts(items: readonly SyncConflictItem[]): number {
  return callRust<number>('countSyncScheduleConflicts', { items: conflictKeys(items) });
}

export function countContentConflicts(items: readonly SyncConflictItem[]): number {
  return callRust<number>('countSyncContentConflicts', { items: conflictKeys(items) });
}

export function countStructureConflicts(items: readonly SyncConflictItem[]): number {
  return callRust<number>('countSyncStructureConflicts', { items: conflictKeys(items) });
}

type SettingKey = { local: Pick<SettingsConflict['local'], 'key'> };

/** 全局设置整套计 1 个对象，每个复习牌组各计 1 个对象；缺少键的旧条目无法归并，逐条计入。 */
export function countSettingsConflicts(items: readonly SettingKey[]): number {
  return callRust<number>('countSyncSettingsConflicts', { items: settingKeys(items) });
}

type Pending = readonly { reason?: unknown }[];

/** 完整报告用于扣减，截断列表仅用于缺失字段的回退。 */
export function summarizePending(rawEntries?: number, pending?: Pending): PendingCounts {
  return callRust<PendingCounts>('countSyncPending', {
    rawEntries,
    items: pending?.map(item => ({ reason: item?.reason })),
  });
}

export function structureConflictCount(rawEntries?: number, pending?: Pending): number {
  return summarizePending(rawEntries, pending).structure;
}

export function structurePendingEntries(rawEntries?: number, pending?: Pending): number {
  return summarizePending(rawEntries, pending).entries;
}

export function countConflictObjects(counts: Partial<Omit<ConflictObjectCounts, 'total'>>): number {
  const count = (value: unknown) => Math.max(0, Number(value) || 0);
  return count(counts.content) + count(counts.structure) + count(counts.schedule) + count(counts.settings);
}

// 跨桥只带计数所需字段，避免传输正文、历史和整棵预览树。
function conflictKeys(items: readonly SyncConflictItem[]) {
  return items.map((item: SyncConflictItem & { partition?: unknown; section?: unknown }) => ({
    kind: item.kind,
    nodeId: item.nodeId,
    partition: item.partition,
    section: item.section,
  }));
}

function settingKeys(items: readonly SettingKey[]) {
  return items.map(item => ({ local: { key: item?.local?.key } }));
}

export function summarizeContentEntries(
  items: readonly SyncConflictItem[],
  settings: readonly SettingsConflict[] = [],
) {
  return callRust<ConflictObjectCounts & { structurePendingEntries: number }>('countSyncConflicts', {
    items: conflictKeys(items),
    settings: settingKeys(settings),
    includeEntries: true,
  });
}

/** 冲突面板与提示共用：一次返回四类对象数与总数。 */
export function summarizeConflicts(
  items: readonly SyncConflictItem[],
  settings: readonly SettingsConflict[] = [],
): ConflictObjectCounts {
  return callRust<ConflictObjectCounts>('countSyncConflicts', {
    items: conflictKeys(items),
    settings: settingKeys(settings),
  });
}

export type StructureSectionId = 'todo' | 'system' | 'memory';

export type StructureSectionRecord = {
  partition?: unknown;
  section?: unknown;
};

/** 结构记录按待办/体系/记忆分区归类；非法入参由 Rust InvalidInput 或核心加载错误原样抛出。 */
export function planStructureSections(items: readonly StructureSectionRecord[]): StructureSectionId[] {
  if (!items.length) return [];
  const payload = items.map(item => ({
    partition: item?.partition ?? null,
    section: item?.section ?? null,
  }));
  return callRust<{ sections: StructureSectionId[] }>('planStructureSections', {
    items: payload,
  }).sections;
}
