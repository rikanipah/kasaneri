/** 同步窗口展开存储详情时，仅异步查询当前库的两个数据库文件及其写前日志。 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { IpcMain } from 'electron';
import { t } from '../../core/i18n';
import type { WindowHost } from '../window-host';

export function registerSyncStorage(
  ipc: Pick<IpcMain, 'handle'>,
  windows: Pick<WindowHost, 'isSyncWindow'>,
  current: () => { owner: object; path: string; libraryId: string },
) {
  ipc.handle('sync:storage', async event => {
    if (!windows.isSyncWindow(event.sender)) throw Error(t('无效请求。'));
    const { owner, path, libraryId } = current();
    const sizes = await Promise.all(
      ['library.sqlite', 'history.sqlite', 'library.sqlite-wal', 'history.sqlite-wal'].map(async name => {
        try {
          const info = await lstat(join(path, name));
          if (!info.isFile()) throw Error(t('无法读取数据库文件信息'));
          return info.size;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw Error(t('无法读取数据库文件信息'));
        }
      }),
    );
    if (!windows.isSyncWindow(event.sender) || owner !== current().owner) throw Error(t('资料库正在切换。'));
    const files = sizes.filter(n => n !== null);
    return {
      libraryId,
      path,
      files: files.length,
      bytes: files.reduce((a, b) => a + b, 0),
      missing: sizes[0] === null || sizes[1] === null,
    };
  });
}
