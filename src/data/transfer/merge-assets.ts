/** 合库附件只独占创建，数据库回滚后按路径、登记和文件身份复核。 */
import { constants, copyFileSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../../core/i18n';

type Cleanup = {
  onRollback(cleanup: () => void): void;
  existingPath(id: string): string | undefined;
  registeredPaths(): Iterable<{ relative_path?: unknown }>;
};

function invalid(): never {
  throw Error(t('附件路径无效。'));
}

function parts(relative: string) {
  const names = relative.split(/[\\/]/);
  for (const name of names) {
    if (!name || /[<>:"|?*]|[. ]$/.test(name) || [...name].some(ch => ch.charCodeAt(0) < 32)) invalid();
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) invalid();
  }
  return names;
}

// 从资料库根目录逐段核实，拒绝符号链接、目录联接和非普通文件。
function locate(root: string, names: string[], create = false) {
  let path = root;
  for (const segment of ['assets', ...names.slice(0, -1)]) {
    path = join(path, segment);
    let entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry && create) {
      mkdirSync(path);
      entry = lstatSync(path);
    }
    if (!entry) return;
    if (!entry.isDirectory() || entry.isSymbolicLink()) invalid();
  }
  const file = join(path, names[names.length - 1]);
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (info && (!info.isFile() || info.isSymbolicLink())) invalid();
  const stamp = info ? [info.dev, info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs, info.size].join(':') : null;
  return { file, stamp };
}

function key(relative: string) {
  return relative.replaceAll('\\', '/').toLowerCase();
}

export function mergeAssetCopier(source: string, target: string, cleanup: Cleanup) {
  const created = new Map<string, string>();
  const undo = () => {
    const retained = new Set<string>();
    for (const row of cleanup.registeredPaths()) retained.add(key(String(row.relative_path)));
    for (const [relative, stamp] of created) {
      if (retained.has(key(relative))) continue;
      try {
        const current = locate(target, parts(relative));
        if (current?.stamp === stamp) unlinkSync(current.file);
      } catch {
        // 路径已被替换或文件仍在占用时不强删，继续核实其他附件。
      }
    }
  };
  let registered = false;
  return (relative: string, existingId?: string) => {
    const from = locate(source, parts(relative));
    const destination = existingId === undefined ? relative : cleanup.existingPath(existingId);
    if (!destination) invalid();
    const names = parts(destination);
    const to = locate(target, names, !!from?.stamp);
    // 与旧版相同，缺失文件不阻止迁移元数据。已有目标绝不覆盖或纳入清理。
    if (!from?.stamp || !to || to.stamp) return;
    if (!registered) {
      cleanup.onRollback(undo);
      registered = true;
    }
    copyFileSync(from.file, to.file, constants.COPYFILE_EXCL);
    const copied = locate(target, names);
    if (!copied?.stamp) invalid();
    created.set(destination, copied.stamp);
  };
}
