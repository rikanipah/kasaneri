/** 装配桌面窗口、资料库、同步、备份及受限 IPC 接口。 */

import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { app, dialog, ipcMain, protocol } from 'electron';
import { getLocale, parseLocale, setLocale, t } from '../core/i18n';
import { assetHandler } from './assets';
import { createIpcHost } from './ipc-host';
import { createLibraryHost } from './library-host';
import { LocalUiState } from './local-state';
import { installApplicationLogging } from './logging';
import { defaultDataDirectory } from './paths';
import { createWindowHost } from './window-host';

app.commandLine.appendSwitch('disable-features', 'OverlayScrollbar');
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-wayland-ime');
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'reading-asset',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

const appDirectory = realpathSync(app.isPackaged ? dirname(app.getPath('exe')) : resolve(__dirname, '..'));
const defaultDataDir = defaultDataDirectory(appDirectory);
const configuredDataDir = process.env.READING_DATA_DIR;
const dataDirectoryOverride =
  configuredDataDir && existsSync(configuredDataDir) ? realpathSync(configuredDataDir) : configuredDataDir;
const baseDataDir = dataDirectoryOverride || defaultDataDir;
const stateDir = join(dirname(baseDataDir), 'state');
const startupFile = join(stateDir, 'startup.json');

const uiState = new LocalUiState(stateDir);
setLocale(parseLocale(uiState.get('language')) ?? getLocale());
app.commandLine.appendSwitch('lang', getLocale());
const writeLog = installApplicationLogging(stateDir);
app.setPath('userData', join(stateDir, 'window-profile'));
app.setName('Kasaneri');

const windows = createWindowHost(__dirname);
const libraries = createLibraryHost({
  createIpcHost,
  baseDir: __dirname,
  defaultDataDir,
  dataDirectoryOverride,
  stateDir,
  startupFile,
  writeLog,
});
const ipc = createIpcHost({
  windows,
  uiState,
  getPaths: () => libraries.getPaths(),
  activeDatabase: () => libraries.activeDatabase(),
  writeLog,
  isShuttingDown: () => libraries.isShuttingDown(),
});

windows.registerIpc(ipcMain);
ipc.registerIpc(ipcMain);
libraries.registerIpc(ipcMain, windows, ipc);

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    const target = windows.mainWindows()[0] ?? windows.getMainWindow();
    if (target && !target.isDestroyed()) {
      if (target.isMinimized()) target.restore();
      target.focus();
    }
  });

  app
    .whenReady()
    .then(async () => {
      protocol.handle(
        'reading-asset',
        assetHandler(() => libraries.getPaths().libraryDir, ipc.call),
      );
      const started = await libraries.bootAndStartServices(
        ipcMain,
        windows,
        {
          call: ipc.call,
          protectedCards: ipc.protectedCards,
          setNotifyLocalChange: ipc.setNotifyLocalChange,
        },
        async () => {
          const mainWindow = windows.createWorkspaceWindow(false);
          windows.setMainWindow(mainWindow);
          await windows.loadWorkspace(mainWindow);
        },
      );
      if (!started) {
        app.quit();
        return;
      }
    })
    .catch(error => {
      dialog.showErrorBox(t('程序启动失败'), String(error));
      app.quit();
    });

  app.on('window-all-closed', async () => {
    if (!windows.getMainWindow()) return;
    libraries.setShuttingDown(true);
    try {
      ipc.closeTerminals();
    } finally {
      await libraries.shutdown();
      app.quit();
    }
  });
}
