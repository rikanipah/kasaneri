/** 主进程 IPC 业务请求转发、附件导入、外部启动与选卡器桥接。 */
import { ClipboardItem, clipboard, dialog, ipcMain, shell, type BrowserWindow, type WebContents } from 'electron';
import { registerTableExport } from './table-file';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { workerErrorCounts } from '../core/action-contracts';
import { t } from '../core/i18n';
import type { Asset, CardPickOptions, CatalogPage, Material } from '../core/model';
import type { HighlightMovePublication, ImageOcclusionPublication, TrashActions } from '../data/contracts';
import { DIRECTORY_MOVE_ACTIONS, type DirectoryMoveActions } from '../data/directory-moves';
import { importAttachments, readWebImage, WebImageError, type IncomingAttachment } from './assets';
import { restoreSnapshot } from './snapshot';
import { selectAnkiImport } from './import-parameters';
import type { WindowHost } from './window-host';

export interface MainRequestDeps {
  paths: {
    dataDir: () => string;
    libraryDir: () => string;
  };
  actions: {
    allowed: Set<string>;
    studyViewActions: Set<string>;
    relationViewActions: Set<string>;
    zoneViewActions: Set<string>;
  };
  windows: {
    isOurWindow: (sender: WebContents) => boolean;
    windowOf: (sender: WebContents) => BrowserWindow | null;
    isWorkspaceWindow: (win: BrowserWindow) => boolean;
    allWindows: () => BrowserWindow[];
    openCardWindow: (id: string) => void;
    openPickerWindow: (key: string) => BrowserWindow | undefined;
  };
  worker: {
    call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    waitForDatabase: () => Promise<void>;
    notifyLocalChange: (action: string) => void;
    broadcastMain: (channel: string, ...args: unknown[]) => void;
    broadcastOthers: (sender: WebContents, channel: string, ...args: unknown[]) => void;
  };
  pickDirectory: (title: string, createDirectory?: boolean) => Promise<string | undefined>;
}

type CardSelection = string | string[] | null;

export function registerMainRequests(groupedDeps: MainRequestDeps): void {
  const deps = {
    ...groupedDeps.paths,
    ...groupedDeps.actions,
    ...groupedDeps.windows,
    ...groupedDeps.worker,
    pickDirectory: groupedDeps.pickDirectory,
  };
  registerTableExport(deps);
  ipcMain.handle('reading:request', async (event, action, payload) => {
    if (action === 'importAnkiBundle' || action === 'importAnkiPackage' || action === 'importAnkiDirectory') {
      const owner = deps.windowOf(event.sender);
      if (!owner) throw Error(t('无效请求。'));
      const target = deps.libraryDir();
      const selected = await selectAnkiImport(owner, action, deps.pickDirectory);
      if (!selected) return null;
      if (target !== deps.libraryDir() || owner !== deps.windowOf(event.sender)) throw Error(t('资料库正在切换。'));
      const result = await deps.call(selected.action, selected.input);
      deps.notifyLocalChange(selected.action);
      deps.broadcastMain('reading:synced-content', true);
      return result;
    }
    if (action === 'importMarkdownSystem' && deps.windowOf(event.sender)) {
      const sourcePath = await deps.pickDirectory(t('选择 Markdown 文件夹'));
      if (!sourcePath) return null;
      const result = await deps.call('importMarkdownToSystem', { sourcePath });
      deps.notifyLocalChange('importMarkdownToSystem');
      deps.broadcastMain('reading:synced-content', true);
      return result;
    }

    if (!deps.isOurWindow(event.sender) || !deps.allowed.has(action)) throw Error(t('无效请求。'));
    if (action === 'cardWindow') {
      deps.openCardWindow(String(payload?.id || ''));
      return true;
    }
    if (action === 'openPath') {
      const target = String((payload as { path?: unknown } | null)?.path || '');
      if (target) await shell.openPath(target);
      return true;
    }
    if (action === 'pickFileLink') {
      const owner = deps.windowOf(event.sender);
      if (!owner) return null;
      const result = await dialog.showOpenDialog(owner, { title: t('选择要链接的文件'), properties: ['openFile'] });
      const path = result.filePaths[0];
      return result.canceled || !path ? null : { name: basename(path), url: pathToFileURL(path).href };
    }
    if (action === 'openFileLink') {
      let path: string;
      try {
        if (typeof payload?.url !== 'string' || !/^file:\/\//i.test(payload.url)) throw Error();
        path = fileURLToPath(new URL(payload.url));
      } catch {
        throw Error(t('无效的本地文件链接。'));
      }
      const error = await shell.openPath(path);
      if (error) throw Error(t('无法打开外部文件：{0}', error));
      return;
    }
    if (action === 'openImageAsset' || action === 'copyImageAsset' || action === 'revealAttachment') {
      const id = payload?.id;
      if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw Error(t('附件缺失'));
      const asset = await deps.call<Asset | null>('asset', { id });
      if (!asset || (action !== 'revealAttachment' && !asset.mime.startsWith('image/'))) throw Error(t('附件缺失'));
      const file = join(deps.libraryDir(), 'assets', asset.relativePath);
      if (action === 'revealAttachment') {
        if (!existsSync(file)) throw Error(t('附件缺失'));
        shell.showItemInFolder(file);
        return;
      }
      if (action === 'copyImageAsset') {
        const bytes = await sharp(file).rotate().png().toBuffer();
        const png = new Blob([new Uint8Array(bytes)], { type: 'image/png' });
        await clipboard.write([new ClipboardItem({ 'image/png': png })]);
      } else {
        const error = await shell.openPath(file);
        if (error) throw Error(t('无法打开外部文件：{0}', error));
      }
      return;
    }

    const result = await deps.call(action, payload).catch(error => {
      if (action !== 'restoreStudyEnabledBatch' || !(error instanceof Error)) throw error;
      // IPC 只依赖消息文本。清除张数已包含在总数中，旧版仅有清除张数时才回退。
      const { conflictCount, clearedCount } = workerErrorCounts(error);
      const count = conflictCount ?? clearedCount;
      if (!count) throw error;
      throw Error(error.message + ' ' + t('冲突卡片数：{0}', count));
    });
    if (
      (action === 'assetTrashUnused' && Number((result as { moved: number }).moved) > 0) ||
      ((action === 'assetRestore' || action === 'assetPurge') && result === true)
    )
      deps.broadcastOthers(event.sender, 'reading:asset-trash-changed');

    if (action === 'save') {
      const input = payload as { id?: string; content?: string; answer?: string; documents?: unknown };
      deps.broadcastOthers(event.sender, 'reading:card-saved', {
        id: String(input?.id || ''),
        revision: Number((result as { revision?: unknown } | null)?.revision) || 0,
        content: typeof input?.content === 'string' ? input.content : '',
        answer: typeof input?.answer === 'string' ? input.answer : '',
        documents: input?.documents,
      });
    }
    if (action === 'changeKind' || action === 'undoChangeKind') {
      const card = result as Material;
      deps.broadcastOthers(event.sender, 'reading:card-saved', {
        id: card.id,
        revision: card.revision,
        content: card.content,
        answer: card.answer,
        documents: card.documents,
        kind: card.kind,
      });
      deps.broadcastOthers(event.sender, 'reading:study-changed', false, true, true);
      return result;
    }
    if (action === 'pasteHighlight' || action === 'undoHighlightPaste') {
      const { saved, parents, response } = result as HighlightMovePublication;
      deps.broadcastOthers(event.sender, 'reading:card-saved', saved);
      deps.broadcastOthers(event.sender, 'reading:directory-moved', parents);
      deps.notifyLocalChange(action);
      return response;
    }
    if (action === 'saveImageOcclusion' || action === 'undoImageOcclusion') {
      const { undo, saved, parents } = result as ImageOcclusionPublication;
      for (const card of saved) deps.broadcastOthers(event.sender, 'reading:card-saved', card);
      for (const parentId of parents) {
        if (action === 'undoImageOcclusion')
          deps.broadcastOthers(event.sender, 'reading:node-removed', parentId, parentId);
        else deps.broadcastOthers(event.sender, 'reading:synced-content', true, parentId);
      }
      if (saved.length || parents.length) deps.notifyLocalChange(action);
      return undo;
    }
    if (DIRECTORY_MOVE_ACTIONS.some(moveAction => moveAction === action)) {
      const { affectedParents } = result as DirectoryMoveActions['move']['output'];
      if (affectedParents.length) {
        deps.broadcastOthers(event.sender, 'reading:directory-moved', affectedParents);
        deps.notifyLocalChange(action);
      }
      return result;
    }
    if (action === 'openDiary') {
      if ((result as { created: boolean }).created) {
        deps.notifyLocalChange('create');
        deps.broadcastOthers(event.sender, 'reading:synced-content', true);
        deps.broadcastOthers(event.sender, 'reading:study-changed', false, true, false);
      }
      return result;
    }
    if (action === 'configPreview' || action === 'deckConfigPreview' || action === 'configPreviewCancel') return result;
    if (action === 'optimizeBatchDraft' || action === 'optimizeBatch') {
      const saved = (result as import('../core/optimization-batch').OptimizationBatchState).saved;
      if (saved) {
        deps.notifyLocalChange(saved);
        deps.broadcastOthers(event.sender, 'reading:study-changed', saved === 'configSave', false, false);
      }
      return result;
    }
    // 确认成功才按原保存动作通知同步与其他窗口。
    const savedAction =
      action === 'configConfirm' ? 'configSave' : action === 'deckConfigConfirm' ? 'deckConfigSave' : action;
    if (action !== 'trashCleanup' || (result as TrashActions['trashCleanup']['output']).purged > 0)
      deps.notifyLocalChange(savedAction);
    const relationsChanged = deps.relationViewActions.has(action);
    const zonesChanged = deps.zoneViewActions.has(action);
    if (deps.studyViewActions.has(savedAction) || action === 'trashRestore' || relationsChanged || zonesChanged)
      deps.broadcastOthers(
        event.sender,
        'reading:study-changed',
        savedAction === 'configSave',
        relationsChanged,
        zonesChanged,
      );

    if (action === 'convertHighlight' && result) deps.broadcastOthers(event.sender, 'reading:synced-content', true);
    if (action === 'create' || action === 'createMemoryChild') {
      const created = (result as { node?: Material }).node;
      if (!created) return result;
      const requestedParent = (payload as { parentId?: string | null }).parentId;
      const nodeId =
        action === 'createMemoryChild' ? created.id : (payload as { wrapId?: string }).wrapId ? null : created.id;
      deps.broadcastOthers(
        event.sender,
        'reading:synced-content',
        true,
        requestedParent || created.parentId || null,
        nodeId || null,
      );
      deps.broadcastOthers(
        event.sender,
        'reading:study-changed',
        false,
        true,
        created.kind === 'cloze' || created.kind === 'material',
      );
    }
    if (action === 'rename') {
      const { id, title } = payload as { id: string; title: string };
      for (const target of deps.allWindows()) {
        if (!target.isDestroyed() && target.webContents !== event.sender)
          target.webContents.send('reading:node-renamed', id, title.trim());
      }
    }
    if (action === 'remove') {
      const { parentId, destinationId } = result as TrashActions['remove']['output'];
      deps.broadcastOthers(event.sender, 'reading:node-removed', parentId, destinationId);
    }
    if (action === 'undoCreation') {
      const { parentId, removedFromId } = result as TrashActions['undoCreation']['output'];
      deps.broadcastOthers(event.sender, 'reading:node-removed', removedFromId, parentId);
    }
    if (action === 'removeSelection' || action === 'trashRestore')
      deps.broadcastOthers(event.sender, 'reading:synced-content', true);
    return result;
  });

  ipcMain.handle('reading:import-files', async (event, files: IncomingAttachment[]) => {
    if (!deps.isOurWindow(event.sender) || !Array.isArray(files) || files.length > 100) throw Error(t('无效附件。'));
    await deps.waitForDatabase();
    return importAttachments(deps.dataDir(), files, deps.call);
  });
  ipcMain.handle('reading:import-web-image', async (event, source: unknown) => {
    if (!deps.isOurWindow(event.sender)) throw Error(t('无效附件。'));
    await deps.waitForDatabase();
    const dataDir = deps.dataDir();
    let image: IncomingAttachment;
    try {
      image = await readWebImage(source);
    } catch (error) {
      if (!(error instanceof WebImageError)) throw error;
      return { code: error.code, message: error.message, status: error.status };
    }
    return importAttachments(dataDir, [image], deps.call);
  });

  const cardPickRequests = new Map<number, { options: CardPickOptions; finish: (selection: CardSelection) => void }>();
  ipcMain.handle('reading:pick-card', async (event, payload: CardPickOptions) => {
    if (
      !deps.isOurWindow(event.sender) ||
      !payload ||
      typeof payload.sourceId !== 'string' ||
      !['related', 'memory'].includes(payload.kind) ||
      !['all', 'parent', 'child', 'sibling'].includes(payload.scope) ||
      (payload.multiple !== undefined && typeof payload.multiple !== 'boolean') ||
      (payload.cardKind !== undefined && !['topic', 'material', 'cloze'].includes(payload.cardKind))
    )
      throw Error(t('无效请求。'));
    const options: CardPickOptions = {
      sourceId: payload.sourceId,
      kind: payload.kind,
      scope: payload.scope,
      multiple: payload.multiple === true,
      ...(payload.cardKind ? { cardKind: payload.cardKind } : {}),
    };
    const child = deps.openPickerWindow('IR-picker-' + randomUUID());
    if (!child) return null;
    child.maximize();
    return new Promise<CardSelection>(resolve => {
      const key = child.webContents.id;
      const ownerClosed = () => {
        finish(null);
        if (!child.isDestroyed()) child.close();
      };
      const finish = (selection: CardSelection) => {
        if (!cardPickRequests.delete(key)) return;
        event.sender.removeListener('destroyed', ownerClosed);
        resolve(selection);
      };
      cardPickRequests.set(key, { options, finish });
      event.sender.once('destroyed', ownerClosed);
      child.once('closed', () => finish(null));
    });
  });
  ipcMain.handle('reading:picker-options', event => cardPickRequests.get(event.sender.id)?.options ?? null);
  ipcMain.handle('reading:picker-finish', async (event, payload) => {
    const pending = cardPickRequests.get(event.sender.id);
    if (!pending) return false;
    const selection: unknown = payload?.selection;
    if (selection === null) {
      pending.finish(null);
      return true;
    }
    const chosen = pending.options.multiple ? selection : [selection];
    if (!Array.isArray(chosen) || !chosen.length || chosen.some(id => typeof id !== 'string' || !id))
      throw Error(t('无效请求。'));
    const ids = [...new Set<string>(chosen)];
    for (let start = 0; start < ids.length; start += 10000) {
      const nodeIds = ids.slice(start, start + 10000);
      const eligible = await deps.call<CatalogPage>('catalog', {
        pick: pending.options,
        nodeIds,
        limit: nodeIds.length,
        countTotal: false,
      });
      if (eligible.items.length !== nodeIds.length) throw Error(t('卡片不存在。'));
    }
    pending.finish(pending.options.multiple ? ids : ids[0]);
    return true;
  });

  ipcMain.handle('reading:launch', async (event, payload: unknown) => {
    const owner = deps.windowOf(event.sender);
    if (!owner || !deps.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const input = (payload || {}) as { command?: unknown; args?: unknown; cwd?: unknown };
    const command = typeof input.command === 'string' ? input.command.trim() : '';
    const args = Array.isArray(input.args) ? input.args.slice(0, 20).map(value => String(value).slice(0, 512)) : [];
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : deps.dataDir();
    if (!command || command.length > 512 || /[\u0000-\u001f]/.test(command)) throw Error(t('启动命令无效。'));
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw Error(t('工作目录不存在：{0}', cwd));
    const terminal = command.toLowerCase() === 'cmd' || command.toLowerCase() === 'cmd.exe' || command === ':terminal';
    const child = terminal
      ? spawn('cmd.exe', ['/d', '/s', '/c', 'start', '', 'cmd.exe'], {
          cwd,
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
      : spawn(command, args, { cwd, detached: true, stdio: 'ignore', windowsHide: false });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      child.once('spawn', () => resolvePromise());
      child.once('error', rejectPromise);
    });
    child.unref();
    return { ok: true, pid: child.pid };
  });
}

export interface SnapshotIpcDeps {
  libraryDir: () => string;
  windows: Pick<WindowHost, 'windowOf' | 'isWorkspaceWindow' | 'prepareSnapshotRestore'>;
  snapshot: {
    withSnapshot: <T>(run: () => Promise<T>) => Promise<T>;
    exportSnapshot: (destination: string) => Promise<string>;
    isShuttingDown: () => boolean;
    setLibrarySwitching: (value: boolean) => void;
  };
  host: {
    closeDatabase: () => Promise<void>;
    bootDatabase: () => Promise<void>;
    writeLog: (context: string, error: unknown) => void;
    relaunch: () => void;
  };
}

export function registerSnapshotIpc(groupedDeps: SnapshotIpcDeps): void {
  const deps = {
    libraryDir: groupedDeps.libraryDir,
    ...groupedDeps.windows,
    ...groupedDeps.snapshot,
    ...groupedDeps.host,
  };
  ipcMain.handle('reading:snapshot:export', async (event, payload: unknown) => {
    const owner = deps.windowOf(event.sender);
    if (!owner || !deps.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const destination =
      typeof payload === 'string' && payload
        ? payload
        : (
            await dialog.showOpenDialog(owner, {
              title: t('选择快照保存位置'),
              properties: ['openDirectory', 'createDirectory'],
            })
          ).filePaths[0];
    if (!destination) return { ok: false, cancelled: true };
    return { ok: true, path: await deps.exportSnapshot(destination) };
  });
  ipcMain.handle('reading:snapshot:import', async (event, payload: unknown) => {
    const sender = event.sender;
    const owner = deps.windowOf(sender);
    if (!owner || !deps.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const target = deps.libraryDir();
    let navigated = false;
    const invalidate = () => {
      navigated = true;
    };
    const assertTarget = () => {
      if (navigated || deps.isShuttingDown() || deps.libraryDir() !== target) throw Error(t('资料库正在关闭或重启。'));
    };
    sender.on('did-start-loading', invalidate);
    let cancel: (() => void) | undefined;
    let restored = false;
    try {
      const source =
        typeof payload === 'string' && payload
          ? payload
          : (
              await dialog.showOpenDialog(owner, {
                title: t('选择快照文件夹（含 manifest.json）'),
                properties: ['openDirectory'],
              })
            ).filePaths[0];
      if (!source) return { ok: false, cancelled: true };
      assertTarget();
      if (deps.windowOf(sender) !== owner) throw Error(t('无效请求。'));
      // 不在快照队列内等窗口保存；窗口可能已有一个需要该队列的任务。
      const lease = await deps.prepareSnapshotRestore(owner);
      cancel = lease.cancel;
      return await deps.withSnapshot(async () => {
        assertTarget();
        lease.assertValid();
        let closing = false;
        try {
          await restoreSnapshot(source, target, async () => {
            assertTarget();
            lease.assertValid();
            deps.setLibrarySwitching(true);
            closing = true;
            await deps.closeDatabase();
            assertTarget();
            lease.assertValid();
          });
          restored = true;
        } catch (error) {
          if (closing && !deps.isShuttingDown() && existsSync(join(target, 'library.sqlite'))) {
            try {
              await deps.bootDatabase();
              deps.setLibrarySwitching(false);
            } catch (reason) {
              deps.writeLog(t('重新打开原资料库'), reason);
              throw Error(t('导入失败，原资料库已保留。请重启程序。'), { cause: error });
            }
          }
          throw error;
        }
        // 成功后旧窗口仍冻结，直到正常重启；恢复不走切库的关闭副窗／重载路径。
        if (!deps.isShuttingDown()) deps.relaunch();
        return { ok: true };
      });
    } finally {
      if (!restored) cancel?.();
      sender.off('did-start-loading', invalidate);
    }
  });
}
