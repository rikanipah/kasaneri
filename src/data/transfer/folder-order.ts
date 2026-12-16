/** 按父目录先于子目录的次序排列文件夹，保留兄弟间原有次序且不依赖递归栈。 */
import { t } from '../../core/i18n';

export function parentFirstFolders<T>(folders: ReadonlyMap<string, T>, parentOf: (item: T) => string | null): string[] {
  const ordered: string[] = [];
  const children = new Map<string, string[]>();
  for (const [id, item] of folders) {
    const parent = parentOf(item);
    if (!parent || !folders.has(parent)) ordered.push(id);
    else {
      const siblings = children.get(parent);
      if (siblings) siblings.push(id);
      else children.set(parent, [id]);
    }
  }
  for (const id of ordered) {
    const branch = children.get(id);
    if (branch) for (const child of branch) ordered.push(child);
  }
  if (ordered.length !== folders.size) throw Error(t('目录包含循环关系。'));
  return ordered;
}
