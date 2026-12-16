/** 通用二叉最小堆与基于祖先路径前缀树的同源子树层次打散器。 */

export class BinaryHeap<T> {
  private readonly data: T[] = [];

  constructor(private readonly compare: (a: T, b: T) => number) {}

  get size(): number {
    return this.data.length;
  }

  peek(): T | undefined {
    return this.data[0];
  }

  push(item: T): void {
    this.data.push(item);
    this.siftUp(this.data.length - 1);
  }

  pop(): T | undefined {
    const n = this.data.length;
    if (n === 0) return undefined;
    const top = this.data[0];
    const last = this.data.pop()!;
    if (n > 1) {
      this.data[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.compare(this.data[i], this.data[parent]) >= 0) break;
      const tmp = this.data[i];
      this.data[i] = this.data[parent];
      this.data[parent] = tmp;
      i = parent;
    }
  }

  private siftDown(index: number): void {
    let i = index;
    const n = this.data.length;
    while (true) {
      const left = i * 2 + 1;
      const right = left + 1;
      let smallest = i;
      if (left < n && this.compare(this.data[left], this.data[smallest]) < 0) smallest = left;
      if (right < n && this.compare(this.data[right], this.data[smallest]) < 0) smallest = right;
      if (smallest === i) break;
      const tmp = this.data[i];
      this.data[i] = this.data[smallest];
      this.data[smallest] = tmp;
      i = smallest;
    }
  }
}

interface BranchChunk<T> {
  items: Array<{ item: T; order: number; group: string }>;
  firstOrder: number;
}

interface TrieNode<T> {
  children: Map<string, TrieNode<T>>;
  leaves: Array<{ item: T; order: number; group: string }>;
}

/** 将短分支元素均匀穿插进长分支中，优先切分最长同源连续段。 */
function interleaveTwoBranches<T>(longer: BranchChunk<T>, shorter: BranchChunk<T>): BranchChunk<T> {
  const result = longer.items.slice();
  const sItems = shorter.items;
  if (sItems.length === 0) return { items: result, firstOrder: longer.firstOrder };
  if (result.length === 0) return { items: sItems.slice(), firstOrder: shorter.firstOrder };

  for (let k = 0; k < sItems.length; k++) {
    let bestStart = 0;
    let bestLen = 1;
    let runStart = 0;
    for (let i = 1; i <= result.length; i++) {
      if (i < result.length && result[i].group === result[runStart].group) continue;
      const runLen = i - runStart;
      if (runLen > bestLen) {
        bestLen = runLen;
        bestStart = runStart;
      }
      runStart = i;
    }
    const insertAt = bestLen > 1 ? bestStart + Math.ceil(bestLen / 2) : Math.min(result.length, (k + 1) * 2 - 1);
    result.splice(insertAt, 0, sItems[k]);
  }
  return { items: result, firstOrder: Math.min(longer.firstOrder, shorter.firstOrder) };
}

/** 合并同一父节点下的多个兄弟分支：若全为单元素分支则保持原紧急度顺序。 */
function mergeSiblingBranches<T>(branches: BranchChunk<T>[]): BranchChunk<T> {
  if (branches.length === 0) return { items: [], firstOrder: Number.MAX_SAFE_INTEGER };
  if (branches.length === 1) return branches[0];
  if (branches.every(b => b.items.length === 1)) {
    branches.sort((a, b) => a.firstOrder - b.firstOrder);
    return {
      items: branches.flatMap(b => b.items),
      firstOrder: branches[0].firstOrder,
    };
  }
  const heap = new BinaryHeap<BranchChunk<T>>((a, b) => a.items.length - b.items.length || a.firstOrder - b.firstOrder);
  for (const branch of branches) heap.push(branch);
  while (heap.size > 1) {
    const a = heap.pop()!;
    const b = heap.pop()!;
    const [shorter, longer] = a.items.length <= b.items.length ? [a, b] : [b, a];
    heap.push(interleaveTwoBranches(longer, shorter));
  }
  return heap.pop()!;
}

/**
 * 按祖先路径建轻量前缀树并自底向上非递归后序归并兄弟分支，
 * 避免同一本书或父卡下的子卡扎堆连续出现。
 */
export function disperseByAncestorPath<T extends { id?: string; pathIds?: readonly string[] }>(
  items: readonly T[],
): T[] {
  if (items.length <= 2) return [...items];

  const root: TrieNode<T> = { children: new Map(), leaves: [] };
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const path = item.pathIds && item.pathIds.length > 0 ? item.pathIds : [item.id ?? String(i)];
    let node = root;
    for (let depth = 0; depth < path.length - 1; depth++) {
      const seg = path[depth];
      let child = node.children.get(seg);
      if (!child) {
        child = { children: new Map(), leaves: [] };
        node.children.set(seg, child);
      }
      node = child;
    }
    const group = path.length >= 2 ? path[path.length - 2] : path[0];
    node.leaves.push({ item, order: i, group });
  }

  const stack: Array<{ node: TrieNode<T>; visited: boolean }> = [{ node: root, visited: false }];
  const results = new Map<TrieNode<T>, BranchChunk<T>>();

  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (!top.visited) {
      top.visited = true;
      for (const child of top.node.children.values()) {
        stack.push({ node: child, visited: false });
      }
      continue;
    }
    stack.pop();
    const branches: BranchChunk<T>[] = [];
    for (const child of top.node.children.values()) {
      const merged = results.get(child);
      if (merged && merged.items.length > 0) branches.push(merged);
    }
    for (const leaf of top.node.leaves) {
      branches.push({ items: [leaf], firstOrder: leaf.order });
    }
    results.set(top.node, mergeSiblingBranches(branches));
  }

  return (results.get(root)?.items ?? []).map(entry => entry.item);
}
