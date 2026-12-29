/** 导出选择只接受发起窗口的当前页面回复，关闭或切库时取消。 */
import { randomUUID } from 'node:crypto';
import type { BrowserWindow, IpcMainEvent } from 'electron';
import { t } from '../core/i18n';

export async function chooseExportParameters(owner: BrowserWindow, targetName?: string): Promise<boolean | null> {
  const page = owner.webContents;
  if (page.isDestroyed() || page.isLoadingMainFrame()) return null;
  const token = randomUUID();
  const options = {
    message: targetName ? t('导出至资料库「{0}」', targetName) : t('导出为资料库文件'),
    detail: targetName
      ? t('勾选后，目标库将采用本次导出的全局学习参数和导入牌组的设置。已有卡片不会重新排程。')
      : t('无论是否勾选，都会保留卡片的排程和学习历史。'),
    checkboxLabel: t('一并导出待办参数、复习设置和 FSRS 参数'),
    checkboxChecked: false,
    cancelId: 1,
  };
  const ipc = page.ipc;
  return new Promise(resolve => {
    function finish(choice: boolean | null) {
      ipc.off('reading:export-choice', receive);
      page.off('did-start-loading', cancel);
      page.off('render-process-gone', cancel);
      page.off('destroyed', cancel);
      resolve(choice);
    }
    const cancel = () => finish(null);
    function receive(event: IpcMainEvent, id: string, response: unknown, checked: unknown) {
      if (id !== token || event.senderFrame !== page.mainFrame) return;
      finish(response === 0 && typeof checked === 'boolean' ? checked : null);
    }
    ipc.on('reading:export-choice', receive);
    page.once('did-start-loading', cancel);
    page.once('render-process-gone', cancel);
    page.once('destroyed', cancel);
    try {
      page.send('reading:export-parameters', token, options);
    } catch {
      cancel();
    }
  });
}
