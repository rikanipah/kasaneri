/** 资料库导入导出与合库 IPC 注册。 */
import { dialog, type IpcMain } from 'electron';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from '../../core/i18n';
import { readLibraryRegistry, resolveLibraryPaths } from '../libraries';
import { exportLibraryPackage, extractLibraryPackage, importLibraryAsNew } from '../library-package';
import { writeSnapshot } from '../snapshot';
import type { WindowHost } from '../window-host';

export interface TransferIpcContext {
  stateDir: string;
  getPaths: () => { dataDir: string; libraryDir: string };
  windows: WindowHost;
  withSnapshot: <T>(run: () => Promise<T>) => Promise<T>;
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  notifyLocalChange: (action: string) => void;
}

export function registerLibraryTransferIpc(ipcMain: IpcMain, ctx: TransferIpcContext): void {
  const { stateDir, getPaths, windows, withSnapshot, call, notifyLocalChange } = ctx;

  ipcMain.handle('reading:libraries-export', async (event, target: unknown) => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const registry = readLibraryRegistry(stateDir);
    const active = registry.libraries.find(entry => entry.id === registry.activeId) ?? registry.libraries[0];
    const libraryName = active?.name || t('默认库');
    const safeBase = libraryName.replace(/[\\/:*?"<>|]/g, '_') + '.kasaneri';
    const destination =
      typeof target === 'string' && target.trim()
        ? target.trim()
        : (
            await dialog.showSaveDialog(owner, {
              title: t('导出资料库'),
              defaultPath: safeBase,
              filters: [{ name: 'Kasaneri Library', extensions: ['kasaneri'] }],
            })
          ).filePath;
    if (!destination) return { ok: false, cancelled: true };
    const path = await withSnapshot(() => exportLibraryPackage(getPaths().libraryDir, libraryName, destination));
    return { ok: true, path };
  });

  ipcMain.handle('reading:libraries-export-to-library', async (event, targetLibraryId: unknown) => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !windows.isWorkspaceWindow(owner) || typeof targetLibraryId !== 'string' || !targetLibraryId.trim()) {
      throw Error(t('无效请求。'));
    }
    const { dataDir, libraryDir } = getPaths();
    const registry = readLibraryRegistry(stateDir);
    const active = registry.libraries.find(entry => entry.id === registry.activeId) ?? registry.libraries[0];
    const target = registry.libraries.find(entry => entry.id === targetLibraryId);
    if (!target) throw Error(t('找不到指定的资料库。'));
    if (target.id === registry.activeId) throw Error(t('不能导出到当前正在打开的资料库。'));
    const sourceName = active?.name || t('默认库');
    const targetPaths = resolveLibraryPaths(dataDir, target);
    const stage = await mkdtemp(join(tmpdir(), 'kn-lib-direct-'));
    try {
      const snapDir = await withSnapshot(() => writeSnapshot(libraryDir, stage));
      const report = await call<{
        folderId: string;
        folderTitle: string;
        cards: number;
        folders: number;
        assets: number;
        reviews: number;
      }>('mergeIntoTargetLibrary', {
        sourceLibraryDir: join(snapDir, 'library'),
        targetLibraryDir: targetPaths.libraryDir,
        libraryName: sourceName,
      });
      return { ok: true, targetName: target.name, report };
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  });

  ipcMain.handle('reading:libraries-export-cards', async (event, rawOptions: unknown) => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !rawOptions || typeof rawOptions !== 'object') throw Error(t('无效请求。'));
    const opts = rawOptions as {
      ids?: unknown;
      mode?: unknown;
      target?: unknown;
      targetLibraryId?: unknown;
      targetPath?: unknown;
    };
    const ids = Array.isArray(opts.ids)
      ? opts.ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    const mode = opts.mode === 'move' ? 'move' : opts.mode === 'keep' ? 'keep' : null;
    const target = opts.target === 'library' ? 'library' : opts.target === 'file' ? 'file' : null;
    if (!ids.length || !mode || !target) throw Error(t('无效请求。'));

    const { dataDir } = getPaths();
    const registry = readLibraryRegistry(stateDir);
    const active = registry.libraries.find(entry => entry.id === registry.activeId) ?? registry.libraries[0];
    const sourceName = active?.name || t('默认库');
    let destinationFile = '';
    let targetEntry: (typeof registry.libraries)[number] | undefined;

    if (target === 'file') {
      if (typeof opts.targetPath === 'string' && opts.targetPath.trim()) {
        destinationFile = opts.targetPath.trim();
      } else {
        const safeBase = sourceName.replace(/[\\/:*?"<>|]/g, '_') + '-cards.kasaneri';
        const picked = await dialog.showSaveDialog(owner, {
          title: mode === 'move' ? t('移除导出为资料库文件') : t('保留导出为资料库文件'),
          defaultPath: safeBase,
          filters: [{ name: 'Kasaneri Library', extensions: ['kasaneri'] }],
        });
        if (picked.canceled || !picked.filePath) return { ok: false, cancelled: true };
        destinationFile = picked.filePath;
      }
    } else {
      const targetId = typeof opts.targetLibraryId === 'string' ? opts.targetLibraryId.trim() : '';
      targetEntry = registry.libraries.find(entry => entry.id === targetId);
      if (!targetEntry) throw Error(t('找不到指定的资料库。'));
      if (targetEntry.id === registry.activeId) throw Error(t('不能导出到当前正在打开的资料库。'));
    }

    const stage = await mkdtemp(join(tmpdir(), 'kn-cards-export-'));
    const stagedLibDir = join(stage, 'library');
    try {
      const staged = await call<{
        cards: number;
        folders: number;
        assets: number;
        reviews: number;
        exportedCardIds: string[];
        removableFolderIds: string[];
      }>('exportCardsStage', { ids, targetLibraryDir: stagedLibDir });

      let outPath: string | undefined;
      let outTargetName: string | undefined;
      let outCards = staged.cards;
      let outFolders = staged.folders;
      let outAssets = staged.assets;
      let outReviews = staged.reviews;

      if (target === 'file') {
        outPath = await exportLibraryPackage(stagedLibDir, sourceName, destinationFile);
      } else {
        const targetPaths = resolveLibraryPaths(dataDir, targetEntry!);
        const merged = await call<{
          folderId: string;
          folderTitle: string;
          cards: number;
          folders: number;
          assets: number;
          reviews: number;
        }>('mergeIntoTargetLibrary', {
          sourceLibraryDir: stagedLibDir,
          targetLibraryDir: targetPaths.libraryDir,
          libraryName: sourceName,
        });
        outTargetName = targetEntry!.name;
        outCards = merged.cards;
        outFolders = merged.folders;
        outAssets = merged.assets;
        outReviews = merged.reviews;
      }

      let removedCount = 0;
      if (mode === 'move') {
        const removed = await call<{ removed: number }>('removeExportedCards', {
          cardIds: staged.exportedCardIds,
          folderIds: staged.removableFolderIds,
        });
        removedCount = removed.removed;
        notifyLocalChange('removeExportedCards');
        windows.broadcastMain('reading:node-removed', null, null);
        windows.broadcastMain('reading:study-changed', false, true, true);
      }

      return {
        ok: true,
        path: outPath,
        targetName: outTargetName,
        cards: outCards,
        folders: outFolders,
        assets: outAssets,
        reviews: outReviews,
        removed: removedCount,
      };
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  });

  ipcMain.handle('reading:libraries-import-new', async (event, source: unknown) => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const filePath =
      typeof source === 'string' && source.trim()
        ? source.trim()
        : (
            await dialog.showOpenDialog(owner, {
              title: t('选择要导入的资料库文件（.kasaneri）'),
              properties: ['openFile'],
              filters: [{ name: 'Kasaneri Library', extensions: ['kasaneri'] }],
            })
          ).filePaths[0];
    if (!filePath) return { ok: false, cancelled: true };
    const imported = await importLibraryAsNew(stateDir, getPaths().dataDir, filePath);
    return { ok: true, ...imported };
  });

  ipcMain.handle('reading:libraries-import-merge', async (event, source: unknown) => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const filePath =
      typeof source === 'string' && source.trim()
        ? source.trim()
        : (
            await dialog.showOpenDialog(owner, {
              title: t('选择要合并到当前库的资料库文件（.kasaneri）'),
              properties: ['openFile'],
              filters: [{ name: 'Kasaneri Library', extensions: ['kasaneri'] }],
            })
          ).filePaths[0];
    if (!filePath) return { ok: false, cancelled: true };
    const extracted = await extractLibraryPackage(filePath);
    try {
      const report = await call<{
        folderId: string;
        folderTitle: string;
        cards: number;
        folders: number;
        assets: number;
        reviews: number;
      }>('mergeLibrary', {
        sourceLibraryDir: extracted.libraryDir,
        libraryName: extracted.libraryName,
      });
      notifyLocalChange('mergeLibrary');
      setTimeout(() => {
        const win = windows.getMainWindow();
        if (win && !win.isDestroyed()) win.webContents.reloadIgnoringCache();
      }, 30);
      return { ok: true, report };
    } finally {
      await extracted.cleanup();
    }
  });
}
