/** 只在原子事务的同步写入阶段响应取消，提交与中止互斥。 */
import { t } from '../../core/i18n';

export function cancellableWrite<T>(buffer: unknown, run: (check: (committing?: boolean) => void) => T): T | null {
  const flag = buffer instanceof SharedArrayBuffer ? new Int32Array(buffer) : null;
  const cancelled = Error(t('已取消'));
  try {
    return run((committing = false) => {
      if (!flag) return;
      // 0 运行，1 已请求取消，2 已进入提交。取消和提交只有一方能从运行态切出。
      const state = committing ? Atomics.compareExchange(flag, 0, 0, 2) : Atomics.load(flag, 0);
      if (state === 1) throw cancelled;
    });
  } catch (error) {
    if (error === cancelled) return null;
    throw error;
  }
}
