/** 资料库导入导出与合库 IPC 注册。 */

import { type BigIntStats, lstatSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dialog, type IpcMain, type WebContents } from 'electron';
import { t } from '../../core/i18n';
import type { LibraryEntry } from '../../core/model';
import { sameExportScope, type ExportSelectionScope } from '../../data/transfer';
import { checkedLibraryPaths, readLibraryRegistry } from '../libraries';
import { exportLibraryPackage, extractLibraryPackage, importExtractedLibrary } from '../library-package';
import { chooseExportParameters } from '../export-parameters';
import { chooseImportParameters } from '../import-parameters';
import { writeSnapshot } from '../snapshot';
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
  const { stateDir, getPaths, windows, locks, services, notifyLocalChange } = ctx;
  const { call, prepareCardMove } = services;
  const withSnapshot = locks.snapshot;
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

  function verifyTarget(source: LibraryEntry, target: LibraryEntry) {
    const registry = verifySource(source);
    if (
      target.id === source.id ||
      !registry.libraries.some(item => item.id === target.id && item.sharedId === target.sharedId)
    )
      throw Error(t('不能导出到当前正在打开的资料库。'));
    return checkedLibraryPaths(getPaths().dataDir, registry, target.id);
  }

  function mergeCheckedTarget(
    source: LibraryEntry,
    target: LibraryEntry,
    sourceLibraryDir: string,
    libraryName: string,
    adoptParameters: boolean,
    move?: unknown,
  ) {
    const targetPaths = verifyTarget(source, target);
    return call<{
      removed?: number;
      folderId: string;
      folderTitle: string;
      cards: number;
      folders: number;
      assets: number;
      reviews: number;
    }>('mergeIntoTargetLibrary', {
      sourceLibraryDir,
      targetLibraryDir: targetPaths.libraryDir,
      libraryName,
      adoptParameters,
      batch: true,
      move,
    });
  }

  function mergeTarget(
    source: LibraryEntry,
    target: LibraryEntry,
    sourceLibraryDir: string,
    libraryName: string,
    adoptParameters: boolean,
  ) {
    return locks.target(target.id, () =>
      mergeCheckedTarget(source, target, sourceLibraryDir, libraryName, adoptParameters),
    );
  }

  ipcMain.handle('reading:libraries-export', async (event, target: unknown) => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const registry = currentRegistry();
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
    const include = await chooseExportParameters(owner);
    if (include === null) return { ok: false, cancelled: true };
    if (windows.windowOf(event.sender) !== owner) throw Error(t('无效请求。'));
    const path = await withSnapshot(() => {
      verifySource(active);
      return exportLibraryPackage(getPaths().libraryDir, libraryName, destination, undefined, include);
    });
    return { ok: true, path };
  });

  ipcMain.handle('reading:libraries-export-to-library', async (event, targetLibraryId: unknown) => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !windows.isWorkspaceWindow(owner) || typeof targetLibraryId !== 'string' || !targetLibraryId.trim()) {
      throw Error(t('无效请求。'));
    }
    const { libraryDir } = getPaths();
    const registry = currentRegistry();
    const active = registry.libraries.find(entry => entry.id === registry.activeId) ?? registry.libraries[0];
    const target = registry.libraries.find(entry => entry.id === targetLibraryId);
    if (!target) throw Error(t('找不到指定的资料库。'));
    if (target.id === registry.activeId) throw Error(t('不能导出到当前正在打开的资料库。'));
    const sourceName = active?.name || t('默认库');
    verifyTarget(active, target);
    const include = await chooseExportParameters(owner, target.name);
    if (include === null) return { ok: false, cancelled: true };
    if (windows.windowOf(event.sender) !== owner) throw Error(t('无效请求。'));
    verifyTarget(active, target);
    const stage = await mkdtemp(join(tmpdir(), 'kn-lib-direct-'));
    try {
      const snapDir = await withSnapshot(() => writeSnapshot(libraryDir, stage));
      const report = await mergeTarget(active, target, join(snapDir, 'library'), sourceName, include);
      return { ok: true, targetName: target.name, report };
    } finally {
      await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  });

  ipcMain.handle('reading:libraries-export-cards', async (event, rawOptions: unknown) => {
    const sender = event.sender;
    const owner = windows.windowOf(sender);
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

    const registry = currentRegistry();
    const active = registry.libraries.find(entry => entry.id === registry.activeId) ?? registry.libraries[0];
    const sourceName = active?.name || t('默认库');
    let destinationFile = '';
    let targetEntry: LibraryEntry | undefined;
    let navigated = false;
    const invalidate = () => {
      navigated = true;
    };
    const verifyOwner = () => {
      if (navigated || windows.windowOf(sender) !== owner) throw Error(t('无效请求。'));
      verifySource(active);
    };
    if (mode === 'move') sender.on('did-start-loading', invalidate);
    try {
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

      const choice = await chooseExportParameters(owner, targetEntry?.name);
      if (choice === null) return { ok: false, cancelled: true };
      verifyOwner();
      const include = choice;
      const preview = () => call<ExportSelectionScope>('exportCardsStage', { ids, previewRemoval: true });
      async function exportCards(lease?: CardMoveLease, scope?: ExportSelectionScope) {
        const verifyMove =
          lease && scope
            ? async () => {
                verifyOwner();
                lease.assertValid();
                const observed = await preview();
                verifyOwner();
                lease.assertValid();
                if (!sameExportScope(scope, observed))
                  throw Error(t('移除导出期间资料已变化或附件不完整，原卡片未删除。请核对源库和目标。'));
              }
            : undefined;
        lease?.assertValid();
        const stage = await mkdtemp(join(tmpdir(), 'kn-cards-export-'));
        const stagedLibDir = join(stage, 'library');
        try {
          verifySource(active);
          const destination =
            targetEntry && mode === 'move'
              ? {
                  id: targetEntry.id,
                  sharedId: targetEntry.sharedId,
                  libraryDir: verifyTarget(active, targetEntry).libraryDir,
                }
              : undefined;
          const source =
            mode === 'move'
              ? { id: active.id, sharedId: active.sharedId, libraryDir: getPaths().libraryDir, destination }
              : null;
          lease?.assertValid();
          const staged = await call<
            ExportSelectionScope & {
              move?: unknown;
              cards: number;
              folders: number;
              assets: number;
              reviews: number;
            }
          >('exportCardsStage', { ids, targetLibraryDir: stagedLibDir, source, expectedScope: scope });
          if (mode === 'move' && !staged.move) throw Error(t('无效请求。'));
          verifySource(active);

          let removedCount = 0;
          let outPath: string | undefined;
          let packed: BigIntStats | undefined;
          let outTargetName: string | undefined;
          let outCards = staged.cards;
          let outFolders = staged.folders;
          let outAssets = staged.assets;
          let outReviews = staged.reviews;

          if (target === 'file') {
            const beforePublish =
              verifyMove &&
              (async (file: BigIntStats) => {
                packed = file;
                await verifyMove();
              });
            outPath = await exportLibraryPackage(stagedLibDir, sourceName, destinationFile, beforePublish, include);
          } else {
            if (!targetEntry) throw Error(t('找不到指定的资料库。'));
            if (verifyMove) await verifyMove();
            const merged =
              mode === 'move'
                ? await mergeCheckedTarget(active, targetEntry, stagedLibDir, sourceName, include, staged.move)
                : await mergeTarget(active, targetEntry, stagedLibDir, sourceName, include);
            if (mode === 'move') {
              if (typeof merged.removed !== 'number') throw Error(t('无效请求。'));
              removedCount = merged.removed;
            }
            outTargetName = targetEntry.name;
            outCards = merged.cards;
            outFolders = merged.folders;
            outAssets = merged.assets;
            outReviews = merged.reviews;
          }

          if (mode === 'move') {
            verifySource(active);
            if (target === 'file') {
              if (!outPath || !verifyMove) throw Error(t('无效请求。'));
              let stamp: string;
              try {
                // 重命名会改变 ctime。先核对临时包身份，再固定发布签章，避免复核选区期间误认替换文件。
                const written = lstatSync(outPath, { bigint: true });
                if (
                  !packed ||
                  !written.isFile() ||
                  written.dev !== packed.dev ||
                  written.ino !== packed.ino ||
                  written.mtimeNs !== packed.mtimeNs ||
                  written.size !== packed.size
                )
                  throw Error(t('无效请求。'));
                stamp = [written.dev, written.ino, written.ctimeNs, written.mtimeNs, written.size].join(':');
                await verifyMove();
              } catch (cause) {
                // 文件发布与删源不是同一步；已写文件留给用户，不能误报成未导出。
                throw Error(
                  t('已导出到：{0}', outPath) +
                    ' · ' +
                    t('移除导出期间资料已变化或附件不完整，原卡片未删除。请核对源库和目标。'),
                  { cause },
                );
              }
              const removed = await call<{ removed: number }>('removeExportedCards', {
                cardIds: staged.exportedCardIds,
                folderIds: staged.removableFolderIds,
                move: staged.move,
                file: { path: outPath, stamp },
              });
              removedCount = removed.removed;
            }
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
      }

      if (mode === 'keep') return await exportCards();
      verifyOwner();
      if (targetEntry) verifyTarget(active, targetEntry);
      const scope = await preview();
      verifyOwner();
      // 编辑回执在队列外获取，目标库锁只包实际暂存与提交，不能相互等待。
      const lease = await prepareCardMove(sender, scope.exportedCardIds);
      try {
        return await (targetEntry
          ? locks.target(targetEntry.id, () => exportCards(lease, scope))
          : withSnapshot(() => exportCards(lease, scope)));
      } finally {
        lease.release();
      }
    } finally {
      if (mode === 'move') sender.off('did-start-loading', invalidate);
    }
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
                    title: t('选择要导入的资料库文件（.kasaneri）'),
                    properties: ['openFile'],
                    filters: [{ name: 'Kasaneri Library', extensions: ['kasaneri'] }],
                  },
            )
          ).filePaths[0];
    if (!filePath) return { ok: false, cancelled: true };
    const extracted = await extractLibraryPackage(filePath);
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

  ipcMain.handle('reading:libraries-import-merge', async (event, source: unknown) => {
    const target = getPaths().libraryDir;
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
    const adoptParameters = await chooseImportParameters(owner);
    if (adoptParameters === null) return { ok: false, cancelled: true };
    const extracted = await extractLibraryPackage(filePath);
    try {
      if (getPaths().libraryDir !== target || windows.windowOf(event.sender) !== owner)
        throw Error(t('资料库正在切换。'));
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
        adoptParameters,
        batch: true,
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
