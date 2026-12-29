/** 同进程 Node 与 Rust 共用资料库时复用 Rust 句柄，避免关闭时删除仍被 Node 使用的 WAL/SHM。 */
import { requireRustCore } from './rust-core';
const handles = new Map<string, number>();
export function withTreeStorageHandle<T>(dataDir: string, callback: (handle: number) => T): T {
  const core = requireRustCore();
  let handle = handles.get(dataDir);
  if (handle === undefined) {
    handle = (JSON.parse(core.storageOpenJson(dataDir, false)) as { handle: number }).handle;
    handles.set(dataDir, handle);
  }
  return callback(handle);
}
export function closeTreeStorage(dataDir: string): void {
  const handle = handles.get(dataDir);
  if (handle === undefined) return;
  handles.delete(dataDir);
  requireRustCore().storageClose(handle);
}
