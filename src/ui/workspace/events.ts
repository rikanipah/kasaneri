/** 工作区强类型异步可等待事件总线，解耦跨视图联动刷新与竞态控制。 */

export type WorkspaceEvent =
  | { type: 'card:saved'; id: string }
  | { type: 'nodes:changed'; ids: readonly (string | null)[]; refreshAnchors?: boolean }
  | { type: 'relations:changed'; cardId?: string | null; refreshAnchors?: boolean }
  | { type: 'counts:invalidated' }
  | { type: 'prerequisites:changed' };

export type WorkspaceEventType = WorkspaceEvent['type'];
export type WorkspaceEventOf<T extends WorkspaceEventType> = Extract<WorkspaceEvent, { type: T }>;
export type WorkspaceEventHandler<T extends WorkspaceEventType> = (event: WorkspaceEventOf<T>) => void | Promise<void>;

export class WorkspaceEventBus {
  private readonly handlers = new Map<WorkspaceEventType, Set<(event: WorkspaceEvent) => void | Promise<void>>>();

  on<T extends WorkspaceEventType>(type: T, handler: WorkspaceEventHandler<T>): () => void {
    let bucket = this.handlers.get(type);
    if (!bucket) {
      bucket = new Set();
      this.handlers.set(type, bucket);
    }
    const wrapped = handler as (event: WorkspaceEvent) => void | Promise<void>;
    bucket.add(wrapped);
    return () => {
      bucket?.delete(wrapped);
    };
  }

  async emit(event: WorkspaceEvent): Promise<void> {
    const bucket = this.handlers.get(event.type);
    if (!bucket || bucket.size === 0) return;
    await Promise.all([...bucket].map(handler => Promise.resolve(handler(event))));
  }
}
