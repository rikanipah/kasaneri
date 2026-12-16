/** 普通文件和跨库导出共用学习参数勾选框，完整备份不走此入口。 */
import { dialog, type BrowserWindow } from 'electron';
import { t } from '../core/i18n';

export async function chooseExportParameters(owner: BrowserWindow, targetName?: string): Promise<boolean | null> {
  const result = await dialog.showMessageBox(owner, {
    type: 'question',
    message: targetName ? t('导出至资料库「{0}」', targetName) : t('导出为资料库文件'),
    detail: targetName
      ? t('勾选后，目标库将采用本次导出的全局学习参数和导入牌组的设置。已有卡片不会重新排程。')
      : t('无论是否勾选，都会保留卡片的排程和学习历史。'),
    checkboxLabel: t('一并导出待办参数、复习设置和 FSRS 参数'),
    checkboxChecked: false,
    buttons: [t('确认导出'), t('取消')],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  return result.response === 0 ? result.checkboxChecked === true : null;
}
