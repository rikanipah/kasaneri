/** 运行时冲突计数汇总：读取数据库冲突并按第 9.6 节裁决对象折算，IPC 只做转发。 */
import type { SettingsConflict, SyncConflictItem } from '../../core/model';
import { countSettingsConflicts, summarizeContentEntries } from '../../core/sync-conflict-counts';
import type { SyncStatus } from './state-store';

export type ConflictDatabase = {
  isDatabaseRunning: () => boolean;
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
};

/** 数据库可用时读取设置冲突对象数；不可用或读取失败时返回 undefined，由调用方保留上次计数。 */
export async function loadSettingsConflictCount(database: ConflictDatabase): Promise<number | undefined> {
  try {
    if (!database.isDatabaseRunning()) return undefined;
    return countSettingsConflicts(await database.call<SettingsConflict[]>('syncSettingsConflicts'));
  } catch {
    return undefined;
  }
}

type ContentStatus = Pick<SyncStatus, 'contentConflicts' | 'structureConflicts' | 'structurePendingEntries'>;

/** 写入内容/结构对象计数：内容按卡、结构按分区，结构等待条目数另存供扣除待写回卡片。 */
export function applyContentConflictCounts(status: ContentStatus, items: readonly SyncConflictItem[]): void {
  setContentCounts(status, summarizeContentEntries(items));
}

function setContentCounts(status: ContentStatus, counts: ReturnType<typeof summarizeContentEntries>) {
  status.contentConflicts = counts.content;
  status.structureConflicts = counts.structure;
  status.structurePendingEntries = counts.structurePendingEntries;
}

/** 冲突列表总数：排程、内容按卡，结构按分区，设置按全局与各牌组，四类独立相加不跨类型去重。 */
export async function conflictListCounts(
  items: readonly SyncConflictItem[],
  database: ConflictDatabase,
  status?: ContentStatus,
) {
  let settings: SettingsConflict[] = [];
  try {
    if (database.isDatabaseRunning()) settings = await database.call<SettingsConflict[]>('syncSettingsConflicts');
  } catch {
    // 设置冲突读取失败时该类按零计，不阻断其他类型的列表
  }
  const summary = summarizeContentEntries(items, settings);
  if (status) setContentCounts(status, summary);
  const { content, structure, schedule, total } = summary;
  return { count: total, counts: { content, structure, schedule } };
}

export async function summarizeConflictList(items: readonly SyncConflictItem[], database: ConflictDatabase) {
  return (await conflictListCounts(items, database)).count;
}
