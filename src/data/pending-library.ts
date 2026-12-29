/** 延迟建库的单次标记，只在新登记的资料库内写入，首次建库后不再保留。 */
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../core/i18n';

const pendingFile = (dir: string) => join(dir, '.kasaneri-pending');
const prefix = 'kasaneri:create:';

export function markPendingLibrary(dir: string, sharedId: string) {
  writeFileSync(pendingFile(dir), prefix + sharedId, { flag: 'wx' });
}

export function pendingLibraryId(dir: string) {
  const file = pendingFile(dir);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile() && stat.size === prefix.length + 36) {
    const text = readFileSync(file, 'utf8');
    if (text.startsWith(prefix)) return text.slice(prefix.length);
  }
  throw Error(t('资料库身份不一致，请检查原目录和副本。'));
}

export function consumePendingLibrary(dir: string) {
  if (pendingLibraryId(dir)) unlinkSync(pendingFile(dir));
}
