import { CardRelationsPanel } from './panel';

export const manifest = {
  id: 'memory',
  title: '记忆树',
  publicExports: ["manifest", "createMemoryTree"],
  provides: ['MemoryTree'],
  consumes: [],
  emits: [],
  listens: [],
} as const;

export function createMemoryTree(...args: ConstructorParameters<typeof CardRelationsPanel>): CardRelationsPanel {
  return new CardRelationsPanel(...args);
}
