/** 校验窗口和导出目录，在独立线程生成文件并发布完成的副本。 */
import { dialog, type BrowserWindow } from 'electron';
import { mkdtemp, rm, realpath, copyFile, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { getLocale, t } from '../core/i18n';
import { packDirectoryToZipStream } from './zip-stream';

type Result = { cards: number; media: number; fatal?: string };
export async function exportStudyFiles(
  owner: BrowserWindow,
  input: unknown,
  current: () => string,
  valid: () => boolean,
) {
  if (!input || typeof input !== 'object' || !('format' in input) || !('memory' in input) || !('media' in input))
    throw Error(t('无效请求。'));
  const { format, memory, media } = input;
  if ((format !== 'anki' && format !== 'markdown') || typeof memory !== 'boolean' || typeof media !== 'boolean')
    throw Error(t('无效请求。'));
  const library = current();
  const choice = await dialog.showOpenDialog(owner, {
    title: t('选择导出文件夹'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (choice.canceled || !choice.filePaths.length) return null;
  const parent = await realpath(choice.filePaths[0]);
  const rel = relative(await realpath(library), parent);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
    throw Error(t('请在当前资料库之外选择导出文件夹。'));
  function check() {
    if (!valid() || current() !== library) throw Error(t('资料库正在切换。'));
  }
  check();
  const anki = format === 'anki';
  const root = await mkdtemp(join(anki ? tmpdir() : parent, '.kn-export-'));
  try {
    const directory = join(root, 'files');
    check();
    const worker = new Worker(join(__dirname, 'worker.cjs'), {
      workerData: { locale: getLocale(), libraryDir: library, studyExport: { format, memory, media, directory } },
    });
    const result = await new Promise<Result>((resolve, reject) => {
      worker.once('message', (message: Result) => (message.fatal ? reject(Error(message.fatal)) : resolve(message)));
      worker.once('error', reject);
      worker.once('exit', () => reject(Error(t('导出未完成。'))));
    }).finally(() => worker.terminate());
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const path = join(parent, (anki ? 'Kasaneri-' : 'Markdown-') + stamp + (anki ? '.colpkg' : ''));
    if (anki) {
      const archive = join(root, 'collection.colpkg');
      await packDirectoryToZipStream(directory, archive);
      check();
      await copyFile(archive, path, constants.COPYFILE_EXCL);
    } else {
      check();
      await rename(directory, path);
    }
    return { ...result, path };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
