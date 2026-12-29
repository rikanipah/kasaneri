/** 主进程 IPC 业务请求转发、附件导入、外部启动与选卡器桥接。 */
import { ClipboardItem, clipboard, dialog, ipcMain, shell, type BrowserWindow, type WebContents } from 'electron';
import { trainingTasks } from './training-tasks';
import { exportStudyFiles } from './study-file-export';
import { restoreCardSnapshot } from './file-snapshot-restore';
import { registerTableExport } from './table-file';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { workerErrorCounts } from '../core/action-contracts';
import { t } from '../core/i18n';
import { isWindowSetting } from '../core/setting-access';
import type { Asset, CardPickOptions, CatalogPage, ConfigurationSnapshot, Material } from '../core/model';
import type { HighlightMovePublication, ImageOcclusionPublication, TrashActions } from '../data/contracts';
import { DIRECTORY_MOVE_ACTIONS, type DirectoryMoveActions } from '../data/directory-moves';
import { importAttachments, readWebImage, WebImageError, type IncomingAttachment } from './assets';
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
    prepareSnapshotRestore: WindowHost['prepareSnapshotRestore'];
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

export function registerMainRequests(groupedDeps: MainRequestDeps, routes = ipcMain): void {
  const deps = {
    ...groupedDeps.paths,
    ...groupedDeps.actions,
    ...groupedDeps.windows,
    ...groupedDeps.worker,
    pickDirectory: groupedDeps.pickDirectory,
  };
  registerTableExport(deps, routes);
  const batches = new Map<WebContents, Int32Array>();
  routes.handle('reading:cancel-browser-batch', event => {
    const flag = batches.get(event.sender);
    return !!flag && Atomics.compareExchange(flag, 0, 0, 1) === 0;
  });
  const training = trainingTasks();
  routes.handle('reading:cancel-training', event => training.cancel(event.sender));
  let importing: { sender: WebContents; id: string; flag: Int32Array } | undefined;
  routes.handle('reading:cancel-import', (event, id: unknown) => {
    if (!importing || importing.sender !== event.sender || importing.id !== id) return false;
    return Atomics.compareExchange(importing.flag, 0, 0, 1) === 0;
  });
  routes.handle('reading:request', async (event, action, payload) => {
    if (action === 'exportStudyFiles') {
      const owner = deps.windowOf(event.sender);
      if (!owner || !deps.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
      return exportStudyFiles(owner, payload, deps.libraryDir, () => deps.windowOf(event.sender) === owner);
    }
    if (
      action === 'importAnkiBundle' ||
      action === 'importAnkiPackage' ||
      action === 'importAnkiDirectory' ||
      action === 'importMarkdownSystem'
    ) {
      const owner = deps.windowOf(event.sender);
      const id = payload?.taskId ?? randomUUID();
      if (!owner || !deps.isWorkspaceWindow(owner) || typeof id !== 'string' || !id || id.length > 128)
        throw Error(t('无效请求。'));
      if (importing) throw Error(t('已有导入任务正在进行。'));
      const target = deps.libraryDir();
      const flag = new Int32Array(new SharedArrayBuffer(4));
      importing = { sender: event.sender, id, flag };
      try {
        const selected =
          action === 'importMarkdownSystem'
            ? {
                action: 'importMarkdownToSystem',
                input: { sourcePath: await deps.pickDirectory(t('选择 Markdown 文件夹')) },
              }
            : await selectAnkiImport(owner, action, deps.pickDirectory);
        if (!selected || ('sourcePath' in selected.input && !selected.input.sourcePath)) return null;
        if (target !== deps.libraryDir() || owner !== deps.windowOf(event.sender)) throw Error(t('资料库正在切换。'));
        if (Atomics.load(flag, 0) === 1) return { cancelled: true };
        // 提交通常只需几毫秒。仅在提交持续较久时通知窗口，取消本身始终由原子比较裁决。
        const progress = setInterval(() => {
          if (Atomics.load(flag, 0) !== 2) return;
          clearInterval(progress);
          if (!event.sender.isDestroyed()) event.sender.send('reading:import-commit', id);
        }, 100);
        try {
          const result = await deps.call<{ cancelled?: boolean }>(selected.action, {
            ...selected.input,
            cancelBuffer: flag.buffer,
          });
          if (!result.cancelled) {
            deps.notifyLocalChange(selected.action);
            deps.broadcastMain('reading:synced-content', true);
          }
          return result;
        } finally {
          clearInterval(progress);
        }
      } finally {
        importing = undefined;
      }
    }

    if (!deps.isOurWindow(event.sender) || !deps.allowed.has(action)) throw Error(t('无效请求。'));
    if ((action === 'settingGet' || action === 'settingSet') && !isWindowSetting(payload?.key))
      throw Error(t('无效请求。'));
    if (action === 'fileSnapshotRestore') return restoreCardSnapshot(groupedDeps, event.sender, payload);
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
        revealAttachment(file);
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

    if (
      (action === 'optimizeDeck' || action === 'optimizeBatch' || action === 'optimizeBatchDraft') &&
      (payload?.trainingControl !== undefined || payload?.trainingTask !== undefined)
    )
      throw Error(t('无效请求。'));
    if (action === 'optimizeDeck' && payload?.modelVersion === 'FSRS-6') {
      return training.run(event.sender, task => deps.call(action, { ...payload, trainingTask: task.id }));
    }
    const batchStep = (action === 'optimizeBatchDraft' || action === 'optimizeBatch') && payload?.action === 'step';
    const browserBatch =
      action === 'removeSelection' ||
      action === 'setStudyEnabledBatch' ||
      action === 'setRetentionBatch' ||
      action === 'moveCards' ||
      (action === 'resetTodoMemory' && Array.isArray(payload?.ids));
    if (browserBatch) {
      if (batches.has(event.sender)) throw Error(t('批量操作正在进行。'));
      const flag = new Int32Array(new SharedArrayBuffer(4));
      batches.set(event.sender, flag);
      payload = { ...payload, cancelBuffer: flag.buffer };
    }
    const operation = batchStep
      ? training.run(event.sender, task => deps.call(action, { ...payload, trainingControl: task }))
      : deps.call(action, payload);
    const result = await operation
      .finally(() => {
        if (browserBatch) batches.delete(event.sender);
      })
      .catch(error => {
        if (action !== 'restoreStudyEnabledBatch' || !(error instanceof Error)) throw error;
        // IPC 只依赖消息文本。清除张数已包含在总数中，旧版仅有清除张数时才回退。
        const { conflictCount, clearedCount } = workerErrorCounts(error);
        const count = conflictCount ?? clearedCount;
        if (!count) throw error;
        throw Error(error.message + ' ' + t('冲突卡片数：{0}', count));
      });
    if (browserBatch && Array.isArray(result) && !result.length) return result;
    if (
      (action === 'assetTrashUnused' && Number((result as { moved: number }).moved) > 0) ||
      ((action === 'assetRestore' || action === 'assetPurge') && result === true)
    )
      deps.broadcastOthers(event.sender, 'reading:asset-trash-changed');

    if (action === 'configSave' || action === 'configConfirm')
      deps.broadcastMain('reading:theme', (result as ConfigurationSnapshot).settings.theme);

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
      const { parentId, removedFromId, restoredFromId } = result as TrashActions['undoCreation']['output'];
      if (restoredFromId) deps.broadcastOthers(event.sender, 'reading:directory-moved', [restoredFromId, parentId]);
      deps.broadcastOthers(event.sender, 'reading:node-removed', removedFromId, parentId);
    }
    if (action === 'removeSelection' || action === 'clearFolder' || action === 'trashRestore')
      deps.broadcastOthers(event.sender, 'reading:synced-content', true);
    return result;
  });

  routes.handle('reading:import-files', async (event, files: IncomingAttachment[]) => {
    if (!deps.isOurWindow(event.sender) || !Array.isArray(files) || files.length > 100) throw Error(t('无效附件。'));
    await deps.waitForDatabase();
    return importAttachments(deps.dataDir(), files, deps.call);
  });
  routes.handle('reading:import-web-image', async (event, source: unknown) => {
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
  routes.handle('reading:pick-card', async (event, payload: CardPickOptions) => {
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
  routes.handle('reading:picker-options', event => cardPickRequests.get(event.sender.id)?.options ?? null);
  routes.handle('reading:picker-finish', async (event, payload) => {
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

  routes.handle('reading:launch', async (event, payload: unknown) => {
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

/** 资源管理器打开目录后可能没有选中附件。仅在没有选中项时补选，保留用户的新选择。 */
function revealAttachment(file: string): void {
  shell.showItemInFolder(file);
  if (process.platform !== 'win32' || !process.env.SystemRoot) return;
  const command = `
$target = $env:KASANERI_REVEAL_FILE
$folder = [IO.Path]::GetDirectoryName($target)
$shell = New-Object -ComObject Shell.Application
for ($i = 0; $i -lt 12; $i++) {
  foreach ($window in $shell.Windows()) {
    $view = $window.Document
    if ($view.Folder.Self.Path -ne $folder) { continue }
    if ($view.SelectedItems().Count -gt 0) { exit }
    $item = $view.Folder.ParseName([IO.Path]::GetFileName($target))
    if ($item -and $item.Path -eq $target) {
      $view.SelectItem($item, 25)
      exit
    }
  }
  Start-Sleep -Milliseconds 100
}`;
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', command], {
    env: { ...process.env, KASANERI_REVEAL_FILE: file },
    timeout: 4000,
    windowsHide: true,
    stdio: 'ignore',
  });
  // 系统策略禁用脚本时仍保留 Electron 的原生定位。
  child.on('error', () => {});
  child.unref();
}
