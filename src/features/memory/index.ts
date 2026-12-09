import { CardRelationsPanel } from './panel';

/**
 * 关联树分区：左侧关联树（当前卡与手动关系、三段落点拖动、关联/先修入口）。
 * 对外只留 `createMemoryTree` 一个入口；数据仍走装配层传进来的回调与 request。
 */
export const manifest = {
  id: 'memory',
  title: '关联树',
  publicExports: ['manifest', 'createMemoryTree'],
  provides: ['MemoryTree'],
  consumes: [],
  emits: [],
  listens: [],
} as const;

export function createMemoryTree(...args: ConstructorParameters<typeof CardRelationsPanel>): CardRelationsPanel {
  return new CardRelationsPanel(...args);
}
