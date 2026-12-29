/** 桌面窗口默认编辑右键菜单（剪切/复制/粘贴/全选）与导航安全绑定。 */
import { type IpcMain, Menu, type MenuItemConstructorOptions, shell, type WebContents } from 'electron';
import { t } from '../../core/i18n';

export function attachDefaultContextMenu(webContents: WebContents): void {
  webContents.on('context-menu', (_event, params) => {
    const items: MenuItemConstructorOptions[] = [];
    if (params.isEditable) {
      items.push(
        { label: t('剪切'), role: 'cut', enabled: params.editFlags.canCut },
        { label: t('复制'), role: 'copy', enabled: params.editFlags.canCopy },
        { label: t('粘贴'), role: 'paste', enabled: params.editFlags.canPaste },
      );
      if (params.editFlags.canSelectAll) {
        items.push({ type: 'separator' }, { label: t('全选'), role: 'selectAll' });
      }
    } else if (params.selectionText.trim().length > 0) {
      items.push({ label: t('复制'), role: 'copy', enabled: params.editFlags.canCopy });
    }
    if (!items.length) return;
    Menu.buildFromTemplate(items).popup();
  });
}

export function bindWorkspaceWebContents(webContents: WebContents): void {
  webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  webContents.on('will-navigate', event => event.preventDefault());
  attachDefaultContextMenu(webContents);
}

export function registerEditActionIpc(ipcMain: IpcMain, isOurWindow: (sender: WebContents) => boolean): void {
  ipcMain.on('reading:edit-action', (event, action: unknown) => {
    if (!isOurWindow(event.sender) || event.sender.isDestroyed()) return;
    if (action === 'cut') event.sender.cut();
    else if (action === 'copy') event.sender.copy();
    else if (action === 'paste') event.sender.paste();
  });
}
