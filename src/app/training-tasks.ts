/** 训练在数据库线程运行，取消由主线程直接通知共享 Rust 核心。 */
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { t } from '../core/i18n';
import { requireRustCore } from '../core/rust-core';

export function trainingTasks() {
  const active = new Map<WebContents, { id: string; flag: Int32Array }>();
  function cancel(sender: WebContents) {
    const task = active.get(sender);
    if (!task || Atomics.compareExchange(task.flag, 0, 0, 1) !== 0) return false;
    requireRustCore().fsrs6CancelTask?.(task.id);
    return true;
  }
  async function run(sender: WebContents, call: (task: { id: string; flag: Int32Array }) => Promise<unknown>) {
    if (active.has(sender)) throw Error(t('正在用全部符合条件的记录优化参数…'));
    const core = requireRustCore();
    const task = { id: randomUUID(), flag: new Int32Array(new SharedArrayBuffer(4)) };
    if (!core.fsrs6BeginTask || !core.fsrs6CancelTask || !core.fsrs6EndTask || !core.fsrs6BeginTask(task.id))
      throw Error(t('无效请求。'));
    active.set(sender, task);
    try {
      const result = await call(task);
      return Atomics.load(task.flag, 0) === 1 ? { cancelled: true } : result;
    } catch (error) {
      if (Atomics.load(task.flag, 0) === 1) return { cancelled: true };
      throw error;
    } finally {
      active.delete(sender);
      core.fsrs6EndTask(task.id);
    }
  }
  return { run, cancel };
}
