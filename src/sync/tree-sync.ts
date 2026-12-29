/** 三分区整树同步：收集、交换、冲突持久化与选择落盘，纯计划统一委托共享 Rust。 */
import { callRustDomain, requireRustCore } from '../core/rust-core';
import { withTreeStorageHandle } from '../core/tree-storage-handle';
import type { TreePartition, TreeExchangeResult, TreeNode, NodeDiffMark, TreeIssue } from './conflicts';

export type StructureNode = {
  id: string;
  parent: string | null;
  order: number;
  deleted: boolean;
  container: string | null;
  isContainer: boolean;
  kind: string;
  title: string;
};
export type FullTrees = Record<TreePartition, StructureNode[]>;
export type SelectionPlan = {
  ok: boolean;
  writes: unknown[];
  deletedCards: string[];
  removedCards: string[];
  changed: boolean;
  issues: unknown[];
};
export type StoredTreeConflict = {
  peerDeviceId: string;
  partition: TreePartition;
  base: StructureNode[];
  local: StructureNode[];
  remote: StructureNode[];
  diffMarks: NodeDiffMark[];
  issues: TreeIssue[];
};
type SettingsStore = {
  readonly dataDir: string;
  getSetting(key: string): unknown;
  setSetting(key: string, value: unknown): void;
};
const PARTITIONS: TreePartition[] = ['todo', 'system', 'memory'];
const CONFLICTS_KEY = 'syncTreeConflicts';
const baseKey = (peer: string) => `syncTreeBase:${peer}`;

function emptyTrees(): FullTrees {
  return { todo: [], system: [], memory: [] };
}
function stripped(nodes: StructureNode[]): TreeNode[] {
  return nodes.map(node => ({ id: node.id, parent: node.parent, order: node.order, deleted: node.deleted }));
}
function parseTrees(value: unknown): FullTrees {
  const out = emptyTrees();
  if (!value || typeof value !== 'object') return out;
  for (const partition of PARTITIONS) {
    const list = (value as Partial<Record<TreePartition, unknown>>)[partition];
    if (Array.isArray(list)) out[partition] = list as StructureNode[];
  }
  return out;
}
function mobileCall<T>(dataDir: string, op: string, args: object): T {
  return withTreeStorageHandle(
    dataDir,
    handle => JSON.parse(requireRustCore().storageMobileCallJson(handle, op, JSON.stringify(args))) as T,
  );
}

export function collectTrees(repository: Pick<SettingsStore, 'dataDir'>): FullTrees {
  return parseTrees(mobileCall<unknown>(repository.dataDir, 'mobileStructureExchange', {}));
}

/** 将 Rust 判定的四字段节点补回完整结构字段，并按合并后的父子关系重算归属容器。 */
function enrichMerged(
  partition: TreePartition,
  merged: TreeNode[],
  local: StructureNode[],
  remote: StructureNode[],
): StructureNode[] {
  const byId = new Map<string, StructureNode>();
  for (const node of [...remote, ...local]) byId.set(node.id, node);
  const mergedById = new Map(merged.map(node => [node.id, node]));
  const containerOf = (id: string, seen: Set<string>): string | null => {
    if (seen.has(id)) return null;
    seen.add(id);
    const node = mergedById.get(id);
    if (!node || node.deleted || node.parent === null) return null;
    const parent = mergedById.get(node.parent);
    if (!parent || parent.deleted) return null;
    const meta = byId.get(node.parent);
    if (meta?.isContainer || partition === 'memory') return node.parent;
    return containerOf(node.parent, seen);
  };
  return merged.map(node => {
    const meta = byId.get(node.id);
    const isContainer = meta?.isContainer ?? false;
    return {
      id: node.id,
      parent: node.parent,
      order: node.order,
      deleted: node.deleted,
      container: node.deleted || isContainer ? null : containerOf(node.id, new Set()),
      isContainer,
      kind: meta?.kind ?? (isContainer ? 'folder' : 'material'),
      title: meta?.title ?? node.id,
    };
  });
}

export function planSelection(
  partition: TreePartition,
  current: StructureNode[],
  selected: StructureNode[],
): SelectionPlan {
  return callRustDomain<SelectionPlan>('planTreeSelection', { partition, current, selected });
}

export function applySelectionWrites(repository: Pick<SettingsStore, 'dataDir'>, writes: unknown[]): number {
  if (!writes.length) return 0;
  const result = mobileCall<{ applied?: number }>(repository.dataDir, 'mobileStructureApply', {
    writes,
    now: Date.now(),
  });
  return Number(result.applied) || writes.length;
}

function loadConflicts(repository: Pick<SettingsStore, 'getSetting'>): StoredTreeConflict[] {
  const raw = repository.getSetting(CONFLICTS_KEY);
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(parsed) ? (parsed as StoredTreeConflict[]) : [];
}
function setIfChanged(repository: Pick<SettingsStore, 'getSetting' | 'setSetting'>, key: string, value: unknown): void {
  const previous = repository.getSetting(key);
  if (JSON.stringify(previous) === JSON.stringify(value)) return;
  repository.setSetting(key, value);
}
function saveConflicts(repository: Pick<SettingsStore, 'getSetting' | 'setSetting'>, list: StoredTreeConflict[]): void {
  setIfChanged(repository, CONFLICTS_KEY, list);
}
function loadBase(repository: Pick<SettingsStore, 'getSetting'>, peer: string): FullTrees {
  return parseTrees(repository.getSetting(baseKey(peer)));
}
function samePair(item: StoredTreeConflict, peer: string, partition: TreePartition): boolean {
  return item.peerDeviceId === peer && item.partition === partition;
}

export function listTreeConflicts(repository: Pick<SettingsStore, 'getSetting'>): StoredTreeConflict[] {
  return loadConflicts(repository);
}

export function exchangeTrees(
  repository: SettingsStore,
  peerDeviceId: string,
  remoteTrees: FullTrees,
): { trees: FullTrees; applied: number; conflicts: StoredTreeConflict[] } {
  if (!peerDeviceId) throw Error('整树同步缺少对端标识。');
  const local = collectTrees(repository);
  const base = loadBase(repository, peerDeviceId);
  const plan = callRustDomain<TreeExchangeResult>('planTreeExchange', {
    base: { todo: stripped(base.todo), system: stripped(base.system), memory: stripped(base.memory) },
    local: { todo: stripped(local.todo), system: stripped(local.system), memory: stripped(local.memory) },
    remote: {
      todo: stripped(remoteTrees.todo),
      system: stripped(remoteTrees.system),
      memory: stripped(remoteTrees.memory),
    },
  });
  let conflicts = loadConflicts(repository);
  let applied = 0;
  for (const item of plan.partitions) {
    if (item.exchange === 'conflict') {
      conflicts = conflicts.filter(entry => !samePair(entry, peerDeviceId, item.partition));
      conflicts.push({
        peerDeviceId,
        partition: item.partition,
        base: base[item.partition],
        local: local[item.partition],
        remote: remoteTrees[item.partition],
        diffMarks: item.diffMarks,
        issues: item.issues,
      });
      continue;
    }
    conflicts = conflicts.filter(entry => !samePair(entry, peerDeviceId, item.partition));
    const target =
      item.exchange === 'applyRemote'
        ? remoteTrees[item.partition]
        : item.exchange === 'applyMerged' && item.merged
          ? enrichMerged(item.partition, item.merged, local[item.partition], remoteTrees[item.partition])
          : local[item.partition];
    if (
      item.exchange === 'applyMerged' &&
      JSON.stringify(stripped(target)) === JSON.stringify(stripped(local[item.partition]))
    )
      continue;
    const selection = planSelection(item.partition, local[item.partition], target);
    if (!selection.ok) throw Error('整树选择计划无效。');
    // 自动交换不补建缺失卡片：正文与卡片生命周期由内容同步负责，避免占位节点抢先落盘。
    const writes = selection.writes.filter(
      write =>
        !['restoreCard', 'deleteCard', 'removeCard', 'containerDelete'].includes(
          String((write as { type?: unknown }).type),
        ),
    );
    applied += applySelectionWrites(repository, writes);
  }
  const after = collectTrees(repository);
  const nextBase = { ...base };
  for (const item of plan.partitions) {
    if (item.exchange !== 'conflict') nextBase[item.partition] = after[item.partition];
  }
  setIfChanged(repository, baseKey(peerDeviceId), nextBase);
  saveConflicts(repository, conflicts);
  return { trees: after, applied, conflicts: conflicts.filter(entry => entry.peerDeviceId === peerDeviceId) };
}

export function resolveTreeConflict(
  repository: SettingsStore,
  peerDeviceId: string,
  partition: TreePartition,
  choice: 'local' | 'remote',
): { applied: number; deletedCards: string[]; trees: FullTrees } {
  const conflicts = loadConflicts(repository);
  const conflict = conflicts.find(entry => samePair(entry, peerDeviceId, partition));
  if (!conflict) throw Error('整树冲突不存在或已处理。');
  const local = collectTrees(repository);
  const selected = choice === 'local' ? conflict.local : conflict.remote;
  const selection = planSelection(partition, local[partition], selected);
  if (!selection.ok) throw Error('整树选择计划无效。');
  const applied = applySelectionWrites(repository, selection.writes);
  const after = collectTrees(repository);
  const base = loadBase(repository, peerDeviceId);
  base[partition] = after[partition];
  setIfChanged(repository, baseKey(peerDeviceId), base);
  saveConflicts(
    repository,
    conflicts.filter(entry => !samePair(entry, peerDeviceId, partition)),
  );
  return { applied, deletedCards: selection.deletedCards, trees: after };
}
