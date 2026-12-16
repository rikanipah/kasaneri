/** 轻量同步失效发布订阅总线，按事件域自动通知各缓存与会话队列。 */

export type InvalidationTopic = 'hierarchy' | 'schedule' | 'dependencies' | 'settings' | 'queue';

export type InvalidationListener = (topic: InvalidationTopic) => void;

export class StudyInvalidationBus {
  private readonly listeners = new Map<InvalidationTopic, Set<InvalidationListener>>();

  subscribe(topics: InvalidationTopic | InvalidationTopic[], listener: InvalidationListener): () => void {
    const list = Array.isArray(topics) ? topics : [topics];
    for (const topic of list) {
      let bucket = this.listeners.get(topic);
      if (!bucket) this.listeners.set(topic, (bucket = new Set()));
      bucket.add(listener);
    }
    return () => {
      for (const topic of list) {
        this.listeners.get(topic)?.delete(listener);
      }
    };
  }

  emit(topic: InvalidationTopic): void {
    const bucket = this.listeners.get(topic);
    if (!bucket) return;
    for (const listener of bucket) listener(topic);
  }
}
