// 仅处理已绑定身份的命名库。保留根目录中的备份和用户另存的文件。
import { existsSync, lstatSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { t } from '../core/i18n';
import { physicalPath, readDirectoryIdentity } from './library-identity';

export function eraseNamedLibrary(root: string, sharedId: string, commit: () => void) {
  const mismatch = () => Error(t('资料库身份不一致，请检查原目录和副本。'));
  const dir = resolve(root);
  if (dirname(dir) === dir || lstatSync(dir).isSymbolicLink() || readDirectoryIdentity(dir) !== sharedId)
    throw mismatch();
  const entries = ['library', 'trash', 'sync', '.kasaneri-identity.json'].filter(name => existsSync(join(dir, name)));
  if (!entries.includes('library')) throw mismatch();
  for (const name of entries) {
    const item = lstatSync(join(dir, name));
    if (item.isSymbolicLink() || (name === '.kasaneri-identity.json' ? !item.isFile() : !item.isDirectory()))
      throw mismatch();
  }
  const staged = mkdtempSync(join(dir, '.deleting-'));
  const moved: string[] = [];
  try {
    for (const name of entries) {
      renameSync(join(dir, name), join(staged, name));
      moved.push(name);
    }
    if (readDirectoryIdentity(staged) !== sharedId || dirname(physicalPath(staged)) !== physicalPath(dir))
      throw mismatch();
    commit();
  } catch (error) {
    for (const name of moved.reverse()) renameSync(join(staged, name), join(dir, name));
    rmdirSync(staged);
    throw error;
  }
  try {
    rmSync(staged, { recursive: true, maxRetries: 3 });
    if (!readdirSync(dir).length) rmdirSync(dir);
  } catch {
    throw Error(t('已移出列表，但本地文件未清理完毕，请检查「{0}」。', staged));
  }
}
