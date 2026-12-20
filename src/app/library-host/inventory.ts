/** 同步窗口按库请求规模，目录只能来自已校验的登记。统计 Worker 只处理一次请求。 */
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { IpcMain } from 'electron';
import { t } from '../../core/i18n';
import { checkedLibraryPaths, readLibraryRegistry } from '../libraries';
import type { WindowHost } from '../window-host';

export function registerInventory(ipc: IpcMain, windows: WindowHost, stateDir: string, dataDir: () => string) {
  let running = false;
  ipc.handle('sync:inventory', async (event, id: unknown, sharedId: unknown) => {
    if (!windows.isSyncWindow(event.sender) || typeof id !== 'string' || typeof sharedId !== 'string' || running)
      throw Error(t('无效请求。'));
    const readPath = () => {
      const registry = readLibraryRegistry(stateDir);
      if (!registry.libraries.some(entry => entry.id === id && entry.sharedId === sharedId))
        throw Error(t('资料库不存在。'));
      return checkedLibraryPaths(dataDir(), registry, id).libraryDir;
    };
    const libraryDir = readPath();
    const worker = new Worker(join(__dirname, 'worker.cjs'), { workerData: { inventoryOnly: true, libraryDir } });
    running = true;
    try {
      const result = await new Promise<{ cards: number; assets: number }>((resolve, reject) => {
        worker.once('message', message => {
          if (!Number.isSafeInteger(message.cards) || !Number.isSafeInteger(message.assets))
            reject(Error(t('无法读取数据库文件信息')));
          else resolve(message);
        });
        worker.once('error', reject);
        worker.once('exit', () => reject(Error(t('无法读取数据库文件信息'))));
      });
      if (!windows.isSyncWindow(event.sender) || readPath() !== libraryDir) throw Error(t('资料库正在切换。'));
      return result;
    } finally {
      running = false;
      await worker.terminate();
    }
  });
}
