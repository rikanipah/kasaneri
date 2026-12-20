/** 根据同级排序规则和展开状态生成可见行，不改动缓存中的手动位置。 */
import type { NodeKind } from '../../core/model';
import type { TreeBranch, TreeRow } from './tree-render';
import type { TreeOrder } from './tree-sort';

const naturalName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const typeOrder: Record<NodeKind, number> = { folder: 0, topic: 1, material: 2, cloze: 3 };

// 缺少到期日或历史建立时间的卡片在两种方向下均排在有时间的卡片之后。
function byTime(a: number | null | undefined, b: number | null | undefined, ascending: boolean) {
  if (a == null || b == null) return Number(a == null) - Number(b == null);
  return ascending ? a - b : b - a;
}

export function sortTreeRows<
  T extends {
    id?: string;
    title: string;
    kind: NodeKind;
    branchTime?: number;
    hasChildren?: boolean;
    createdTime?: number;
    dueAt?: number | null;
    position?: number;
    relationTime?: number | null;
  },
>(rows: readonly T[], pinnedId?: string | null, order: TreeOrder | 'branchCreated' | 'browser' = 'name'): T[] {
  return [...rows].sort((a, b) => {
    if (pinnedId) {
      const pinned = Number(b.id === pinnedId) - Number(a.id === pinnedId);
      if (pinned) return pinned;
    }
    const folders = Number(b.kind === 'folder') - Number(a.kind === 'folder');
    if (folders) return folders;
    if (order === 'browser') {
      const branches = Number(!!b.hasChildren) - Number(!!a.hasChildren);
      if (branches) return branches;
      const typeDiff = typeOrder[a.kind] - typeOrder[b.kind];
      if (typeDiff) return typeDiff;
    }
    if (order === 'manual') return (a.position ?? 0) - (b.position ?? 0);
    if (order === 'nameDesc') return naturalName.compare(b.title, a.title);
    let difference = 0;
    if (order === 'relation' || order === 'relationAsc')
      difference = byTime(a.relationTime, b.relationTime, order === 'relationAsc');
    if (order === 'created' || order === 'createdAsc')
      difference = byTime(a.createdTime, b.createdTime, order === 'createdAsc');
    if ((order === 'due' || order === 'dueDesc') && a.kind !== 'folder')
      difference = byTime(a.dueAt, b.dueAt, order === 'due');
    if (order === 'branchCreated' && a.kind !== 'folder') difference = byTime(a.branchTime, b.branchTime, false);
    return difference || naturalName.compare(a.title, b.title);
  });
}

export function flattenBranches(
  getBranch: (id: string | null) => TreeBranch | undefined,
  expanded: Set<string>,
  pinned: string | null,
  order: TreeOrder | 'branchCreated' | 'browser',
): TreeRow[] {
  const result: TreeRow[] = [];
  const branchRows = (id: string | null) =>
    sortTreeRows(getBranch(id)?.items ?? [], id === null ? pinned : null, order);
  const stack = [
    { parentId: null as string | null, depth: 0, ancestors: [] as boolean[], index: 0, items: branchRows(null) },
  ];
  while (stack.length) {
    const frame = stack[stack.length - 1],
      branch = getBranch(frame.parentId),
      items = frame.items;
    if (frame.index >= items.length) {
      stack.pop();
      continue;
    }
    const node = items[frame.index++],
      last = frame.index === items.length && !branch?.cursor;
    result.push({ node, parentId: frame.parentId, depth: frame.depth, last, ancestors: frame.ancestors });
    if (node.kind !== 'folder' && !node.hasChildren) expanded.delete(node.id);
    if (expanded.has(node.id))
      stack.push({
        parentId: node.id,
        depth: frame.depth + 1,
        ancestors: [...frame.ancestors, last],
        index: 0,
        items: branchRows(node.id),
      });
  }

  return result;
}
