/** 整树冲突判定、交换、选择写入与分区归类的薄 TS 适配：只做类型声明与单批调用共享 Rust 领域入口。 */
import { callRustDomain } from '../../core/rust-core';
import {
  planStructureSections as corePlanStructureSections,
  type StructureSectionRecord,
} from '../../core/sync-conflict-counts';

export type TreePartition = 'todo' | 'system' | 'memory';
export type StructureSectionId = TreePartition;

/** 规范化后的分区树节点：parent 为 null 表示根层，deleted 为墓碑。 */
export interface TreeNode {
  id: string;
  parent: string | null;
  order: number;
  deleted: boolean;
}

/** 调用方输入的节点：缺省字段由 Rust 按 parent=null、order=0、deleted=false 解析。 */
export interface TreeNodeInput {
  id: string;
  parent?: string | null;
  order?: number;
  deleted?: boolean;
}

export type NodeState =
  | { state: 'present'; parent: string | null; order: number }
  | { state: 'deleted' }
  | { state: 'unseen' };

export type DiffReason = 'localAdded' | 'remoteAdded' | 'localDeleted' | 'remoteDeleted' | 'moved' | 'reordered';

export interface NodeDiffMark {
  id: string;
  local: NodeState;
  remote: NodeState;
  reason: DiffReason;
}

export type TreeSide = 'base' | 'local' | 'remote';

export type TreeIssue =
  | { kind: 'duplicateNode'; side: TreeSide; node: string }
  | { kind: 'invalidParent'; side: TreeSide; node: string; parent: string }
  | { kind: 'cycle'; side: TreeSide; node: string }
  | { kind: 'duplicateOrder'; side: TreeSide; parent: string | null; order: number };

export type TreeConflictStatus = 'unchanged' | 'adoptLocal' | 'adoptRemote' | 'identical' | 'autoMerged' | 'conflict';

/** 与 Rust `TreeConflictReport` 一一对应的 camelCase 结果；merged 仅非冲突时非 null，diffMarks 仅冲突时非空。 */
export interface TreeConflictResult {
  partition: TreePartition;
  status: TreeConflictStatus;
  merged: TreeNode[] | null;
  diffMarks: NodeDiffMark[];
  issues: TreeIssue[];
}

export interface TreeConflictInput {
  partition: TreePartition;
  base: readonly TreeNodeInput[];
  local: readonly TreeNodeInput[];
  remote: readonly TreeNodeInput[];
}

/** 校验与判定全部交给共享 Rust `judgeTreeConflict`，Rust 的 InvalidInput 原样抛出。 */
export function judgeTreeConflict(input: TreeConflictInput): TreeConflictResult {
  return callRustDomain<TreeConflictResult>('judgeTreeConflict', input);
}

export type ThreeTreesInput = Partial<Record<TreePartition, readonly TreeNodeInput[]>>;

export interface TreeExchangeInput {
  base?: ThreeTreesInput;
  local: ThreeTreesInput;
  remote: ThreeTreesInput;
}

export type TreeExchangeAction = 'none' | 'keepLocal' | 'applyRemote' | 'applyMerged' | 'conflict';

export interface TreeExchangePartition {
  partition: TreePartition;
  baseVersion: string;
  localVersion: string;
  remoteVersion: string;
  status: TreeConflictStatus;
  exchange: TreeExchangeAction;
  merged: TreeNode[] | null;
  mergedVersion: string | null;
  diffMarks: NodeDiffMark[];
  issues: TreeIssue[];
}

export interface TreeExchangeResult {
  partitions: TreeExchangePartition[];
  conflicts: TreePartition[];
}

/** 三棵完整树交换计划：逐分区版本标识、三路判断结果与接收端动作。 */
export function planTreeExchange(input: TreeExchangeInput): TreeExchangeResult {
  return callRustDomain<TreeExchangeResult>('planTreeExchange', input);
}

/** 单分区完整树版本标识（与交换计划使用同一规范化哈希）。 */
export function treeVersionId(partition: TreePartition, nodes: readonly TreeNodeInput[]): string {
  return callRustDomain<string>('treeVersionId', { partition, nodes });
}

export interface StructureNodeInput extends TreeNodeInput {
  container?: string | null;
  isContainer?: boolean;
  kind?: string | null;
  title?: string | null;
}

export interface TreeSelectionInput {
  partition: TreePartition;
  current: readonly StructureNodeInput[];
  selected: readonly StructureNodeInput[];
}

export type TreeSelectionWrite =
  | {
      type: 'container';
      partition: TreePartition;
      id: string;
      parent: string | null;
      order: number;
      title: string | null;
    }
  | { type: 'containerDelete'; partition: TreePartition; id: string }
  | {
      type: 'restoreCard';
      partition: TreePartition;
      id: string;
      parent: string | null;
      order: number;
      container: string | null;
      kind: string | null;
      title: string | null;
    }
  | {
      type: 'placeCard';
      partition: TreePartition;
      id: string;
      parent: string | null;
      order: number;
      container: string | null;
    }
  | { type: 'removeCard'; partition: TreePartition; id: string }
  | { type: 'deleteCard'; partition: TreePartition; id: string };

export interface TreeSelectionPlanResult {
  ok: boolean;
  issues: TreeIssue[];
  writes: TreeSelectionWrite[];
  deletedCards: string[];
  removedCards: string[];
  changed: boolean;
}

/** 整树选择写入计划：纯计划，输出按序写入序列，桌面保留事务落盘与数据库读写。 */
export function planTreeSelection(input: TreeSelectionInput): TreeSelectionPlanResult {
  return callRustDomain<TreeSelectionPlanResult>('planTreeSelection', input);
}

export interface TreeDeleteLinkageInput {
  deletedCards: readonly string[];
  partitions: ReadonlyArray<{
    partition: TreePartition;
    base?: readonly TreeNodeInput[];
    local?: readonly TreeNodeInput[];
    remote?: readonly TreeNodeInput[];
  }>;
  conflicts?: ReadonlyArray<{ kind?: string; nodeId?: string }>;
}

export interface TreeDeleteLinkageResult {
  deletedCards: string[];
  partitions: Array<{
    partition: TreePartition;
    beforeStatus: TreeConflictStatus;
    afterStatus: TreeConflictStatus;
    disappeared: boolean;
    merged: TreeNode[] | null;
    diffMarks: NodeDiffMark[];
    issues: TreeIssue[];
  }>;
  cancelledConflicts: number[];
}

/** 删除裁决联动：重判其他分区整树冲突并取消已删除卡片的内容/排程待决冲突。 */
export function planTreeDeleteLinkage(input: TreeDeleteLinkageInput): TreeDeleteLinkageResult {
  return callRustDomain<TreeDeleteLinkageResult>('planTreeDeleteLinkage', input);
}

/** 结构冲突记录按待办/体系/记忆分区归类，委托核心层共享入口。 */
export function planStructureSections(items: readonly StructureSectionRecord[]): StructureSectionId[] {
  return corePlanStructureSections(items);
}
