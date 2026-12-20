/** 定义卡片关联、记忆树投影及先修依赖状态的数据契约。 */
import type { NodeKind } from './nodes';

export type RelationRole = 'parent' | 'child' | 'sibling';
export type MemoryBranch = 'memory' | 'prerequisite' | 'related';

export type CardRelationKind = 'memory' | 'related' | 'sibling';

export type CardRelationKey = {
  parentId: string;
  childId: string;
  kind: CardRelationKind;
};

export type CardRelation = CardRelationKey & {
  title: string;
};

export type CardRelationCandidate = {
  id: string;
  path: string;
};

export type MemoryTreeLink = {
  id: string;
  title: string;
  kind: Exclude<NodeKind, 'folder'>;
};

export interface MemoryTreeCard {
  id: string;
  title: string;
  kind: Exclude<NodeKind, 'folder'>;
  onPath: boolean;
  children: string[];
  memoryChildren: string[];
  related: MemoryTreeLink[];
}

export interface MemoryTreeRowItem {
  relationTime?: number | null;
  key: string;
  id: string;
  title: string;
  kind: Exclude<NodeKind, 'folder'>;
  role: 'parent' | 'current' | 'sibling' | 'child' | 'related' | 'branch';
  depth: number;
  parentId?: string;
  relatedRole?: RelationRole;
  prerequisiteRole?: 'parent' | 'child';
  prerequisiteDirection?: 'requires' | 'requiredBy';
  prerequisiteMastered?: boolean;
  arrow: boolean;
  relation: CardRelationKey | null;
}

export interface MemoryTreeSnapshot {
  roots: string[];
  cards: MemoryTreeCard[];
  rows: MemoryTreeRowItem[];
  prerequisites: string[];
}

export type DependencyOverride = 'require' | 'ignore' | null;

export interface PrerequisiteEntry {
  id: string;
  title: string;
  mode: DependencyOverride;
  mastered: boolean;
  blocked: boolean;
}

export interface PrerequisiteState {
  blocked: boolean;
  cards: PrerequisiteEntry[];
}

export interface PrerequisiteChange {
  id: string;
  prerequisiteId: string;
  mode: DependencyOverride;
  expected: DependencyOverride;
}
