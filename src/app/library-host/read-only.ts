/** 开库前拦截，异常库不会交给编辑窗口、工作线程或同步服务。 */
import { BrowserWindow, dialog } from 'electron';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { rm } from 'node:fs/promises';
import { t } from '../../core/i18n';
import { inconsistentHistory } from '../../data/history-pair';
import { writeRecoveryReport } from '../../data/recovery-report';
import { importLibraryAsNew } from '../library-package';
import { setActiveLibrary } from '../libraries';

async function preview(dir: string) {
  const page = await writeRecoveryReport(dir, tmpdir());
  const win = new BrowserWindow({
    width: 980,
    height: 760,
    icon: join(__dirname, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  });
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const closed = new Promise<void>(resolve => win.once('closed', () => resolve()));
    await win.loadFile(page);
    await closed;
  } finally {
    if (!win.isDestroyed()) win.destroy();
    await rm(dirname(page), { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function checkBeforeOpen(dir: string, state: string, data: string, startup = false) {
  if (!inconsistentHistory(dir)) return true;
  for (;;) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title: t('只读恢复'),
      message: t('资料库完整性校验失败，主库与算法历史库的版本不匹配，已阻止写入。'),
      detail: dir + '\n' + t('卡片与历史分开显示。仅导出校验通过的附件。恢复备份将另建独立资料库。'),
      buttons: [t('查看可读内容'), t('另行导出'), t('导入备份包…'), t('取消')],
      cancelId: 3,
      defaultId: 0,
    });
    if (response === 3) return false;
    try {
      if (response === 0) {
        await preview(dir);
        continue;
      }
      if (response === 1) {
        const folder = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
        if (!folder.canceled) {
          const path = await writeRecoveryReport(dir, folder.filePaths[0]!);
          await dialog.showMessageBox({ message: path });
        }
        continue;
      }
      const choice = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: 'Kasaneri', extensions: ['kn'] }],
      });
      if (choice.canceled) continue;
      const { created } = await importLibraryAsNew(state, data, choice.filePaths[0]!);
      if (startup) setActiveLibrary(state, created.id);
      await dialog.showMessageBox({
        message: t('已恢复到独立资料库，请重新打开。'),
        detail: created.displayName || created.name,
      });
      return false;
    } catch (error) {
      dialog.showErrorBox(t('只读恢复'), String(error));
    }
  }
}
