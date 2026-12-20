/** 单表另存为。仅允许本应用窗口通过系统文件对话框选择新文件。 */
import { dialog, ipcMain, type BrowserWindow, type WebContents } from 'electron';
import { writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute } from 'node:path';
import { t } from '../core/i18n';

export function registerTableExport(
  deps: {
    windowOf: (sender: WebContents) => BrowserWindow | null;
    libraryDir: () => string;
  },
  routes = ipcMain,
) {
  routes.handle('reading:save-table', async (event, format: unknown, text: unknown) => {
    const owner = deps.windowOf(event.sender);
    if (!owner || (format !== 'md' && format !== 'html') || typeof text !== 'string' || !text)
      throw Error(t('无效请求。'));
    if (Buffer.byteLength(text, 'utf8') > 8 * 1024 * 1024) throw Error('EFBIG');
    if (!text.trim()) throw Error('EINVAL');
    const library = deps.libraryDir();
    const { canceled, filePath } = await dialog.showSaveDialog(owner, {
      defaultPath: 'table.' + format,
      filters: [{ name: format === 'md' ? 'Markdown' : 'HTML', extensions: [format] }],
    });
    if (canceled) return false;
    if (owner !== deps.windowOf(event.sender) || library !== deps.libraryDir()) throw Error(t('资料库正在切换。'));
    if (
      !filePath ||
      !isAbsolute(filePath) ||
      extname(filePath).toLowerCase() !== '.' + format ||
      basename(filePath).includes(':')
    )
      throw Error('EINVAL');
    // 文件名只来自系统对话框。即使选定路径后出现同名文件，也不能覆盖。
    try {
      await writeFile(filePath, text, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      // Electron 不传递自定义错误属性。只返回错误码，避免泄露用户选择的路径。
      throw Error((error as NodeJS.ErrnoException).code ?? 'EIO');
    }
    return true;
  });
}
