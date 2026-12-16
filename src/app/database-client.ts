/** 管理数据库 worker 的请求配对、就绪、失败和关闭。 */
import { t } from '../core/i18n';
import type { Worker } from 'node:worker_threads';
import {
  workerErrorCounts,
  type CoreActionContracts,
  type SyncOpAction,
  type WorkerReplyMessage,
  type WorkerRequestMessage,
} from '../core/action-contracts';

type Reply = WorkerReplyMessage;
type PendingRequest = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
const startupTimeoutMs = 30_000;
const shutdownTimeoutMs = 5_000;

export class DatabaseClient {
  readonly ready: Promise<void>;
  private resolveReady!: () => void;
  private rejectReady!: (error: Error) => void;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly startupTimer: ReturnType<typeof setTimeout>;
  private nextId = 0;
  private failure: Error | undefined;
  private closing = false;
  private closeResult: Promise<void> | undefined;

  constructor(
    private readonly worker: Worker,
    private readonly onFailure: (error: Error) => void,
    private readonly requestTimeoutMs = 120_000,
  ) {
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    void this.ready.catch(() => {});
    this.startupTimer = setTimeout(() => this.fail(Error(t('资料库启动超时。'))), startupTimeoutMs);
    worker.on('message', (reply: Reply) => this.receive(reply));
    worker.on('error', reason => this.fail(reason instanceof Error ? reason : Error(String(reason))));
    worker.on('exit', code => this.fail(Error(t('资料库进程已退出（{0}）。', code))));
  }

  get available() {
    return !this.closing && !this.failure;
  }

  request(action: 'syncOpIndex', payload?: { readOnly?: false }): Promise<string>;
  request<K extends keyof CoreActionContracts>(
    action: K,
    ...args: undefined extends CoreActionContracts[K]['input']
      ? [payload?: CoreActionContracts[K]['input']]
      : [payload: CoreActionContracts[K]['input']]
  ): Promise<CoreActionContracts[K]['output']>;
  request<K extends string, T>(action: Exclude<K, SyncOpAction>, payload?: unknown): Promise<T>;
  async request<T = unknown>(action: string, payload?: unknown): Promise<T> {
    await this.ready;
    if (this.closing) throw Error(t('资料库正在关闭。'));
    return this.send<T>(action, payload);
  }

  close(): Promise<void> {
    this.closing = true;
    return (this.closeResult ??= this.closeWorker());
  }

  private async closeWorker(): Promise<void> {
    try {
      if (!this.failure) await this.send('close', undefined, shutdownTimeoutMs);
    } finally {
      this.worker.unref();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.worker.terminate(),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, shutdownTimeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  private send<T>(action: string, payload?: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => this.fail(Error(t('资料库请求超时（{0}）。', action))), timeoutMs);
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      try {
        const message: WorkerRequestMessage = { id, action, payload };
        this.worker.postMessage(message);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  private receive(reply: Reply) {
    if (reply.ready) {
      clearTimeout(this.startupTimer);
      this.resolveReady();
      return;
    }
    if (reply.fatal) {
      this.fail(Error(reply.fatal));
      return;
    }
    if (reply.id === undefined) return;
    const request = this.pending.get(reply.id);
    if (!request) return;
    this.pending.delete(reply.id);
    clearTimeout(request.timer);
    if (reply.error !== undefined) request.reject(Object.assign(Error(reply.error), workerErrorCounts(reply)));
    else request.resolve(reply.result);
  }

  private fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    clearTimeout(this.startupTimer);
    this.rejectReady(error);
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    if (!this.closing) this.onFailure(error);
  }
}
