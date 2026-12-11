/** 定义目录树节点、卡片实体、创建/保存入参及区容器基础模型。 */
import type { CardDocuments } from '../attachment-document';
import type { Anchor, AnchorRangeUpdate } from './anchors';

export type NodeKind = 'folder' | 'topic' | 'material' | 'cloze';
export type ZoneKind = 'review' | 'system';

export interface ZoneContainerRemoval {
  containers: Array<{ id: string; parentId: string | null; title: string; position: number }>;
  cards: Array<{ id: string; containerId: string; position: number | null; parentCardId?: string | null }>;
  deckSettings: Array<{ folderId: string; overrides: string; updatedAt: number }>;
}

export const DEFAULT_REVIEW_DECK_ID = 'review-deck:default';
export const DEFAULT_SYSTEM_FOLDER_ID = 'system-folder:default';

export function isReviewDeckId(id: string): boolean {
  return id.startsWith('review-deck:');
}

export function isSystemFolderId(id: string): boolean {
  return id.startsWith('system-folder:');
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  folderId: string | null;
  priority: number | null;
  sourceId: string | null;
  kind: NodeKind;
  title: string;
  position: number;
  hasChildren: boolean;
}

export function isClozeNode<T extends { kind: NodeKind }>(node: T): node is T & { kind: 'cloze' } {
  return node.kind === 'cloze';
}

export function isFolderNode<T extends { kind: NodeKind }>(node: T): node is T & { kind: 'folder' } {
  return node.kind === 'folder';
}

export interface Material extends TreeNode {
  content: string;
  answer: string;
  documents?: CardDocuments;
  anchor: Anchor | null;
  revision: number;
  metadata?: Record<string, unknown>;
}

export interface NodeInput {
  id: string;
  parentId: string | null;
  sourceId: string | null;
  kind: NodeKind;
  title: string;
  content: string;
  answer: string;
  anchor: Anchor | null;
  position: number;
  metadata?: Record<string, unknown>;
  folderId?: string | null;
  priority?: number | null;
}

export interface DirectoryBranch {
  parentId: string | null;
  items: TreeNode[];
}

export interface ChildrenPage {
  items: TreeNode[];
  cursor: { position: number; id: string } | null;
}

export interface SaveInput {
  id: string;
  revision: number;
  content: string;
  answer: string;
  documents?: CardDocuments;
  anchors?: AnchorRangeUpdate[];
}

export interface CreateInput {
  parentId: string | null;
  kind: NodeKind;
  title?: string;
  content?: string;
  answer?: string;
  documents?: CardDocuments;
  from?: number;
  to?: number;
  section?: 'question' | 'answer';
  revision?: number;
  sourceId?: string;
  prerequisite?: 'parent' | 'child';
  wrapId?: string;
}

export interface FolderInfo {
  id: string;
  title: string;
  parentId: string | null;
}
