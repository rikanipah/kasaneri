/** 浏览窗口共享运行时状态容器：消除 CardBrowser 重复代理样板。 */
import type {
  CardPickOptions,
  CatalogQuery,
  CatalogRow,
  CatalogStatus,
  CatalogTreeNode,
  SyncConflictItem,
} from '../../core/model';
import { ContainerHistory, type BrowserZone } from './browser-containers';
import type { BrowserOpenHost } from './browser-reload';
import type { TagSummary } from './browser-tags';

export type BrowserCard = CatalogTreeNode | CatalogRow;

export interface BrowserState {
  visible: boolean;
  zone: BrowserZone;
  pickOptions: CardPickOptions | null;
  activeId: string | null;
  selectedIds: Set<string>;
  infoId: string | null;
  total: number;
  sequence: number;
  ratio: number;
  folderId: string | null;
  readonly kinds: Set<NonNullable<CatalogQuery['kinds']>[number]>;
  statuses: Set<CatalogStatus>;
  readonly tags: Set<string>;
  tagMode: 'and' | 'or';
  tagFilterText: string;
  allTags: TagSummary[];
  readonly folderHistory: ContainerHistory;
  expandedDecks: Set<string>;
  groupOpen: Record<string, boolean>;
  conflicts: Map<string, SyncConflictItem[]>;
  folderCounts: BrowserOpenHost['folderCounts'];
  groups: Map<string | null, CatalogTreeNode[]>;
  nodes: Map<string, BrowserCard>;
  readonly parents: Map<string, string | null>;
  reviewTable: BrowserOpenHost['reviewTable'] | null;
}

export function createBrowserState(): BrowserState {
  return {
    visible: false,
    zone: 'main',
    pickOptions: null,
    activeId: null,
    selectedIds: new Set(),
    infoId: null,
    total: 0,
    sequence: 0,
    ratio: 42,
    folderId: null,
    kinds: new Set(),
    statuses: new Set(),
    tags: new Set(),
    tagMode: 'and',
    tagFilterText: '',
    allTags: [],
    folderHistory: new ContainerHistory(),
    expandedDecks: new Set(),
    groupOpen: { folder: true, kind: false, status: false, tag: false },
    conflicts: new Map(),
    folderCounts: {},
    groups: new Map(),
    nodes: new Map(),
    parents: new Map(),
    reviewTable: null,
  };
}

/** 兼容生产实例（this.state）与单测直接借用 prototype.reloadHost.call(owner) 两种宿主形态（不污染原对象）。 */
export function bindBrowserHost<T extends object>(
  state: BrowserState | undefined,
  fallback: object,
  extra: T,
): BrowserState & T {
  const target = state ?? fallback;
  return new Proxy(target, {
    get: (t, prop, receiver) =>
      Reflect.has(extra, prop) ? Reflect.get(extra, prop, extra) : Reflect.get(t, prop, receiver),
    set: (t, prop, value, receiver) => Reflect.set(t, prop, value, receiver),
    has: (t, prop) => Reflect.has(extra, prop) || Reflect.has(t, prop),
  }) as BrowserState & T;
}
