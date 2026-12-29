/** 资料库整库备份导出与独立新库导入 IPC；局部导出、跨库传输与合并已取消。 */

import { dialog, type IpcMain, type WebContents } from 'electron';
import { t } from '../../core/i18n';
import type { LibraryEntry } from '../../core/model';
import { checkedLibraryPaths, readLibraryRegistry } from '../libraries';
import { exportLibraryPackage, extractLibraryPackage, importExtractedLibrary } from '../library-package';
import { chooseExportParameters } from '../export-parameters';
import { chooseImportParameters } from '../import-parameters';
import type { WindowHost } from '../window-host';

type CardMoveLease = { assertValid: () => void; release: () => void };

type TransferWindows = Readonly<Pick<WindowHost, 'windowOf' | 'isWorkspaceWindow'>> & {
  readonly getMainWindow: () =>
    | { isDestroyed(): boolean; readonly webContents: Pick<WebContents, 'reloadIgnoringCache'> }
    | undefined;
  readonly broadcastMain: (
    ...args: ['reading:node-removed', null, null] | ['reading:study-changed', false, true, true]
  ) => void;
};

export interface TransferIpcContext {
  stateDir: string;
  getPaths: () => { dataDir: string; libraryDir: string; activeId?: string };
  readonly windows: TransferWindows;
  locks: {
    snapshot: <T>(run: () => Promise<T>) => Promise<T>;
    target: <T>(id: string, run: () => Promise<T>) => Promise<T>;
  };
  services: {
    call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    prepareCardMove: (owner: WebContents, cards: string[]) => Promise<CardMoveLease>;
  };
  notifyLocalChange: (action: string) => void;
}

export function registerLibraryTransferIpc(ipcMain: IpcMain, ctx: TransferIpcContext): void {
  const { stateDir, getPaths, windows } = ctx;

  function currentRegistry() {
    const registry = readLibraryRegistry(stateDir);
    const { activeId } = getPaths();
    return activeId ? { ...registry, activeId } : registry;
  }

  function verifySource(source: LibraryEntry) {
    const registry = currentRegistry();
    if (
      registry.activeId !== source.id ||
      !registry.libraries.some(item => item.id === source.id && item.sharedId === source.sharedId)
    )
      throw Error(t('资料库正在切换。'));
    const { dataDir, libraryDir } = getPaths();
    if (checkedLibraryPaths(dataDir, registry, source.id).libraryDir !== libraryDir) throw Error(t('资料库正在切换。'));
    return registry;
  }

  // 按 md/对齐/01-数据.md:162，桌面端只提供 .kn 整库备份与恢复；旧局部导出、跨库传输与合并通道一律拦截。
  for (const channel of [
    'reading:libraries-export-to-library',
    'reading:libraries-export-cards',
    'reading:libraries-import-merge',
  ] as const) {
    ipcMain.handle(channel, async () => {
      throw Error(t('已取消资料库合并与局部传输，请使用整库备份或设备间同步。'));
    });
  }

  ipcMain.handle('reading:libraries-export', async (event, target: unknown) => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const registry = currentRegistry();
    const active = registry.libraries.find(entry => entry.id === registry.activeId) ?? registry.libraries[0];
    const libraryName = active?.name || t('默认库');
    const safeBase = libraryName.replace(/[\\/:*?"<>|]/g, '_') + '.kn';
    const destination =
      typeof target === 'string' && target.trim()
        ? target.trim()
        : (
            await dialog.showSaveDialog(owner, {
              title: t('导出资料库'),
              defaultPath: safeBase,
              filters: [{ name: 'Kasaneri Library', extensions: ['kn'] }],
            })
          ).filePath;
    if (!destination) return { ok: false, cancelled: true };
    verifySource(active);
    const include = await chooseExportParameters(owner);
    if (include === null) return { ok: false, cancelled: true };
    if (windows.windowOf(event.sender) !== owner) throw Error(t('无效请求。'));
    const path = await ctx.locks.snapshot(() => {
      verifySource(active);
      return exportLibraryPackage(getPaths().libraryDir, libraryName, destination, undefined, include);
    });
    return { ok: true, path };
  });

  ipcMain.handle('reading:libraries-import-new', async (event, source: unknown, legacy?: unknown) => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const dataDir = getPaths().dataDir;
    const filePath =
      typeof source === 'string' && source.trim()
        ? source.trim()
        : (
            await dialog.showOpenDialog(
              owner,
              legacy === true
                ? {
                    title: t('选择快照文件夹（含 manifest.json）'),
                    properties: ['openDirectory'],
                  }
                : {
                    title: t('选择要导入的资料库文件（.kn）'),
                    properties: ['openFile'],
                    filters: [{ name: 'Kasaneri Library', extensions: ['kn'] }],
                  },
            )
          ).filePaths[0];
    if (!filePath) return { ok: false, cancelled: true };
    const extracted = await extractLibraryPackage(filePath, true);
    try {
      const adopt = extracted.backupTime === undefined ? await chooseImportParameters(owner) : undefined;
      if (adopt === null) return { ok: false, cancelled: true };
      if (windows.windowOf(event.sender) !== owner || getPaths().dataDir !== dataDir)
        throw Error(t('资料库正在切换。'));
      const imported = await importExtractedLibrary(stateDir, dataDir, extracted, undefined, adopt);
      return { ok: true, ...imported };
    } finally {
      await extracted.cleanup();
    }
  });
}
