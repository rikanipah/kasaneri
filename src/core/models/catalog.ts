/** 定义卡片浏览查询、分页游标与目录树投影的数据契约。 */
import type { NodeKind, TreeNode } from './nodes';

export type CatalogState =
  | 'new'
  | 'learning'
  | 'review'
  | 'hold'
  | 'buried'
  | 'suspended'
  | 'push'
  | 'unscheduled'
  | 'completed'
  | 'blocked'
  | 'leech';
// 旧版保存的 empty 条件仅兼容读取，现行卡片没有此状态。
export type CatalogStatus = CatalogState | 'due' | 'conflict' | 'empty';

export interface CardPickOptions {
  sourceId: string;
  kind: 'related' | 'memory';
  scope: 'all' | 'parent' | 'child' | 'sibling';
  multiple?: boolean;
  cardKind?: 'topic' | 'material' | 'cloze';
}

export interface CatalogQuery {
  pick?: CardPickOptions;
  nodeIds?: string[];
  query?: string;
  folderId?: string | null;
  kind?: 'all' | 'topic' | 'material' | 'cloze';
  status?: 'all' | CatalogStatus;
  conflictIds?: string[];
  kinds?: NodeKind[];
  statuses?: CatalogStatus[];
  tags?: string[];
  tagMode?: 'and' | 'or';
  sort?: 'created' | 'updated' | 'title' | 'due' | 'kind' | 'folder' | 'state' | 'reps';
  direction?: 'asc' | 'desc';
  offset?: number;
  limit?: number;
  /** 深翻页定位游标：携带上一页返回的 `nextCursor` 时按索引直接续读，无需 `OFFSET`。 */
  cursor?: CatalogCursor | null;
  countTotal?: boolean;
}

export interface CatalogCursor {
  sortValue: string | number | null;
  id: string;
}

export interface CatalogRow {
  id: string;
  title: string;
  kind: NodeKind;
  folderId: string | null;
  folderTitle: string | null;
  deletedAt: string | null;
  state: CatalogState;
  dueAt: number | null;
  reps: number;
  createdAt: string;
  updatedAt: string;
  hold?: boolean;
  // 列表直接透传 SQLite 的开关列。
  reviewEnabled: 0 | 1;
  pushEnabled: 0 | 1;
  reviewReady: 0 | 1;
}

export type CatalogTreeNode = TreeNode &
  Pick<CatalogRow, 'state' | 'deletedAt' | 'hold' | 'reviewEnabled' | 'pushEnabled' | 'reviewReady'>;

export interface CatalogTreeBranch {
  parentId: string | null;
  items: CatalogTreeNode[];
}

export interface CatalogPage {
  items: CatalogRow[];
  total: number;
  offset: number;
  limit: number;
  /** 复杂筛选条件命中数超过计数上限时，`total` 只是封顶值。 */
  totalCapped?: boolean;
  /** 顺序续读下一段的定位游标；排序键不支持索引定位时为 `null`。 */
  nextCursor?: CatalogCursor | null;
}
