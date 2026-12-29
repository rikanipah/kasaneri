/** 读取启动配置、选择资料库并显示首次启动窗口。 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { BrowserWindow, dialog } from 'electron';
import { getLocale, t } from '../core/i18n';
import { attachDefaultContextMenu } from './window-host';
import {
  childLibraryDestination,
  inspectLibraryDestination,
  onboardingDefaults,
  validateLibraryChoice,
  type StartupConfiguration,
} from './startup-library';
export { existingLibrary, type StartupConfiguration } from './startup-library';
export function readStartupConfiguration(path: string): StartupConfiguration | null {
  if (!existsSync(path)) return null;
  const value = JSON.parse(readFileSync(path, 'utf8')) as StartupConfiguration;
  if (typeof value?.dataDir !== 'string' || !isAbsolute(value.dataDir)) throw Error(t('启动配置中的资料库位置无效。'));
  return value;
}

export function saveStartupConfiguration(path: string, configuration: StartupConfiguration): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = path + '.tmp';
  writeFileSync(temporary, JSON.stringify(configuration, null, 2), 'utf8');
  renameSync(temporary, path);
}

export async function showOnboarding(
  defaultDataDir: string,
  stateDir: string,
  parent?: BrowserWindow,
): Promise<StartupConfiguration | null> {
  const window = new BrowserWindow({
    title: t('设置资料库'),
    icon: join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    useContentSize: true,
    width: 650,
    height: 680,
    ...(parent ? { parent, modal: true } : {}),
    minWidth: 560,
    minHeight: 550,
    show: false,
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: join(__dirname, 'onboarding-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  attachDefaultContextMenu(window.webContents);
  window.webContents.ipc.handle('onboarding:default', () => defaultDataDir);
  window.webContents.ipc.handle('onboarding:defaults', () => {
    const { path, name } = onboardingDefaults(defaultDataDir);
    return { path: join(path, name), name };
  });
  // 窗口关闭和 closed 通知之间仍可能收到排队的 IPC。首个有效提交或退出决定结果。
  let closing = false;
  window.once('close', () => {
    closing = true;
  });
  window.webContents.ipc.handle('onboarding:choose', async (_event, mode: unknown) => {
    if (closing) return '';
    const selected = await dialog.showOpenDialog(window, {
      title: t('选择资料库文件夹'),
      properties: mode === 'open' ? ['openDirectory'] : ['openDirectory', 'createDirectory'],
    });
    return closing || selected.canceled ? '' : selected.filePaths[0] || '';
  });
  window.webContents.ipc.handle('onboarding:inspect', (_event, path: unknown) =>
    closing ? undefined : inspectLibraryDestination(path),
  );
  window.webContents.ipc.handle('onboarding:child', (_event, input: unknown) =>
    closing ? undefined : childLibraryDestination(input),
  );
  return new Promise((done, fail) => {
    let selected: StartupConfiguration | null = null;
    const finish = (choice: StartupConfiguration | null) => {
      selected = choice;
      closing = true;
      window.close();
    };
    window.webContents.ipc.handle('onboarding:submit', (_event, input: unknown) => {
      if (closing) return;
      if (input && typeof input === 'object' && 'mode' in input && input.mode === 'createAt' && 'path' in input) {
        const status = inspectLibraryDestination(input.path);
        if (status !== 'available') return status;
      }
      finish(validateLibraryChoice(input, stateDir));
    });
    window.webContents.ipc.handle('onboarding:cancel', () => {
      if (!closing) finish(null);
    });
    window.once('closed', () => done(selected));
    window.once('ready-to-show', () => {
      if (!closing) window.show();
    });
    const query: Record<string, string> = { locale: getLocale() };
    if (parent) {
      const params = new URL(parent.webContents.getURL()).searchParams;
      query.theme = params.get('theme') ?? 'dark';
      query.accent = params.get('accent') ?? '';
    }
    void window.loadFile(join(__dirname, 'onboarding.html'), { query }).catch(error => {
      if (closing) return;
      fail(error);
      if (!window.isDestroyed()) window.destroy();
    });
  });
}
