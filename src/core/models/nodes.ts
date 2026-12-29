/** 定义目录树节点、卡片实体、四态判别联合模型及创建/保存入参。 */
import type { ZoneNameUndo } from '../zone-name-undo';
import type { CardDocuments } from '../attachment-document';
import type { Anchor, AnchorRangeUpdate } from './anchors';
import {
  DEFAULT_REVIEW_DECK_ID,
  DEFAULT_SYSTEM_FOLDER_ID,
  isReviewDeckId,
  isSystemFolderId,
  type ReviewDeckId,
  type SystemFolderId,
} from './ids';

export {
  DEFAULT_REVIEW_DECK_ID,
  DEFAULT_SYSTEM_FOLDER_ID,
  isReviewDeckId,
  isSystemFolderId,
  type ReviewDeckId,
  type SystemFolderId,
};

export type NodeKind = 'folder' | 'topic' | 'material' | 'cloze';
export type ZoneKind = 'review' | 'system';

export interface NodeLaunchMetadata {
  command: string;
  args?: string[];
  cwd?: string;
}

export interface NodeAnkiMetadata {
  sourceKey?: string;
  deck?: string;
  cardId?: string;
  noteId?: string;
  ord?: number;
  tags?: string[];
}

export interface NodeMetadata {
  originalPath?: string;
  launch?: NodeLaunchMetadata | null;
  anki?: NodeAnkiMetadata;
}

export interface ZoneContainerRemoval {
  promoted?: string[];
  promotedNames?: Record<string, ZoneNameUndo>;
  containers: Array<{ id: string; parentId: string | null; title: string; position: number }>;
  cards: Array<{ id: string; containerId: string; position: number | null; parentCardId?: string | null }>;
  deckSettings: Array<{ folderId: string; overrides: string; updatedAt: number }>;
}

export type TreeNode = {
  /** 待办分支内最新的卡片创建时间。 */
  branchTime?: number;
  createdTime?: number;
  dueAt?: number | null;
  id: string;
  parentId: string | null;
  folderId: string | null;
  priority: number | null;
  sourceId: string | null;
  kind: NodeKind;
  title: string;
  position: number;
  hasChildren: boolean;
};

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
  metadata?: NodeMetadata;
}

interface DomainNodeBase extends Omit<Material, 'kind' | 'folderId' | 'answer'> {}

export interface FolderDomainNode extends DomainNodeBase {
  kind: 'folder';
  folderId: null;
  answer: '';
}

export interface TopicCardNode extends DomainNodeBase {
  kind: 'topic';
  folderId: string;
  answer: '';
}

export interface MaterialCardNode extends DomainNodeBase {
  kind: 'material';
  folderId: string;
  answer: '';
}

export interface ClozeCardNode extends DomainNodeBase {
  kind: 'cloze';
  folderId: string;
  answer: string;
}

export type DomainNode = FolderDomainNode | TopicCardNode | MaterialCardNode | ClozeCardNode;

export function toDomainNode(material: Material): DomainNode {
  if (material.kind === 'folder') {
    if (material.folderId !== null) throw Error(`Invalid folder invariant: ${material.id}`);
    return material as FolderDomainNode;
  }
  if (material.folderId === null) throw Error(`Invalid card invariant: ${material.id}`);
  if (material.kind === 'cloze') return material as ClozeCardNode;
  if (material.kind === 'topic') return material as TopicCardNode;
  return material as MaterialCardNode;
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
  metadata?: NodeMetadata;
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
  systemFolderId?: string;
  reviewDeckId?: string;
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
  readingSession?: { sessionId: string; token: string };
}

export interface FolderInfo {
  id: string;
  title: string;
  parentId: string | null;
}
