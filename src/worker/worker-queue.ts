/** Worker 请求双级优先级串行队列：保持单飞无竞态，避免后台重读阻塞交互操作。 */

export const LOW_PRIORITY_ACTIONS: ReadonlySet<string> = new Set([
  'preview',
  'optimizeDeck',
  'retentionReport',
  'simulateWorkload',
  'minimumRetention',
  'statistics',
  'readingStatistics',
  'graphData',
  'assetUsage',
  'syncIdsAll',
  'syncOps',
  'syncOpsStream',
  'syncContentList',
  'syncPointsExport',
  'syncContentRead',
  'syncContentMissing',
  'syncContentAssetRead',
  'syncCacheCandidates',
  'syncPendingCounts',
]);

export function isLowPriorityAction(action: string): boolean {
  return LOW_PRIORITY_ACTIONS.has(action);
}

export class WorkerTaskQueue<T> {
  private readonly high: T[] = [];
  private readonly low: T[] = [];
  private running = false;
  private consecutiveHigh = 0;

  constructor(
    private readonly run: (item: T) => Promise<void>,
    private readonly isLow: (item: T) => boolean,
    private readonly maxHighBurst = 8,
  ) {}

  enqueue(item: T): void {
    if (this.isLow(item)) this.low.push(item);
    else this.high.push(item);
    if (!this.running) void this.drain();
  }

  pending(): { high: number; low: number } {
    return { high: this.high.length, low: this.low.length };
  }

  private next(): T | undefined {
    if (this.high.length && (!this.low.length || this.consecutiveHigh < this.maxHighBurst)) {
      this.consecutiveHigh++;
      return this.high.shift();
    }
    if (this.low.length) {
      this.consecutiveHigh = 0;
      return this.low.shift();
    }
    return undefined;
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      let item = this.next();
      while (item !== undefined) {
        try {
          await this.run(item);
        } catch {
          // 单个任务异常不中断后续队列消费
        }
        item = this.next();
      }
    } finally {
      this.running = false;
      if (this.high.length || this.low.length) void this.drain();
    }
  }
}
