/** 通用二叉最小堆与基于祖先路径前缀树的同源子树层次打散器（打散核心由共享 Rust kn-domain 统一实现）。 */
import { callRustDomain } from '../rust-core';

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

/**
 * 按祖先路径建轻量前缀树并自底向上后序归并兄弟分支，
 * 避免同一本书或父卡下的子卡扎堆连续出现。
 */
export function disperseByAncestorPath<T extends { id?: string; pathIds?: readonly string[] }>(
  items: readonly T[],
): T[] {
  if (items.length <= 2) return [...items];
  const paths: string[][] = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    paths[i] = item.pathIds && item.pathIds.length > 0 ? [...item.pathIds] : [item.id ?? String(i)];
  }
  const order = callRustDomain<number[]>('disperseByAncestorPath', { paths });
  return order.map(idx => items[idx]);
}
