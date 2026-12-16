/** 普通导入单独确认学习参数。完整灾备恢复不经过此入口。 */
import { dialog, type BrowserWindow } from 'electron';
import { t } from '../core/i18n';

export async function chooseImportParameters(owner: BrowserWindow): Promise<boolean | null> {
  const { response } = await dialog.showMessageBox(owner, {
    type: 'question',
    message: t('是否采用导入包中的学习参数？'),
    detail: t(
      '采用时只导入包中提供的待办、复习和 FSRS 参数。跳过时保留本库设置，新库使用默认值。两种选择都不会重新排程。',
    ),
    buttons: [t('跳过参数'), t('采用包内参数'), t('取消')],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  return response === 0 ? false : response === 1 ? true : null;
}

export async function selectAnkiImport(
  owner: BrowserWindow,
  action: 'importAnkiBundle' | 'importAnkiPackage' | 'importAnkiDirectory',
  pickDirectory: (title: string) => Promise<string | undefined>,
) {
  if (action === 'importAnkiBundle') {
    const bundle = await pickDirectory(t('选择 Anki 导出包文件夹'));
    if (!bundle) return null;
    const media = await pickDirectory(t('选择 Anki collection.media 文件夹'));
    if (!media) return null;
    const adoptParameters = await chooseImportParameters(owner);
    return adoptParameters === null ? null : { action: 'importAnkiExport', input: { bundle, media, adoptParameters } };
  }
  let sourcePath: string | undefined;
  if (action === 'importAnkiPackage') {
    const chosen = await dialog.showOpenDialog(owner, {
      title: t('选择 Anki 导出文件（.apkg / .colpkg）'),
      properties: ['openFile'],
      filters: [{ name: 'Anki', extensions: ['apkg', 'colpkg'] }],
    });
    if (!chosen.canceled) sourcePath = chosen.filePaths[0];
  } else sourcePath = await pickDirectory(t('选择 Anki 配置目录（含 collection.anki2）'));
  if (!sourcePath) return null;
  const adoptParameters = await chooseImportParameters(owner);
  return adoptParameters === null ? null : { action: 'importAnkiSource', input: { sourcePath, adoptParameters } };
}
