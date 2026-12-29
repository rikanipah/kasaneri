/** 资料库目录身份与物理路径比较。目录标记不包含设备、连接设置和授权信息。 */
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { t } from '../core/i18n';

const MARKER = '.kasaneri-identity.json';

export function libraryLabel(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 || /[\x00-\x1f\x7f]/u.test(value))
    throw Error(t('显示名称应为 1 至 80 个字符。'));
  return value.trim();
}

/** 目录由路径决定，独立于旧版建库名的 64 字符上限。 */
export function validDirectoryLeaf(name: string) {
  if (!name || name === '.' || name === '..') return false;
  if (process.platform !== 'win32') return !name.includes('/') && !name.includes('\0');
  return (
    !/[ .]$/u.test(name) &&
    !/[<>:"/\\|?*\x00-\x1f]/u.test(name) &&
    !/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(name.split('.', 1)[0]!.trimEnd())
  );
}

export function requireDirectoryLeaf(path: string) {
  const name = basename(path);
  if (!validDirectoryLeaf(name)) throw Error(t('请输入完整的资料库文件夹路径。'));
  return name;
}

function libraryNameError(name: string) {
  if (typeof name !== 'string' || !name || Array.from(name).length > 64) return t('库名需要 1 至 64 个字符。');
  if (name !== name.trim() || name.endsWith('.')) return t('库名首尾不能有空格，末尾不能有句点。');
  if (/[<>:"/\\|?*\x00-\x1f\p{Cs}]/u.test(name)) return t('库名不能包含控制字符或下列符号 < > : " / \\ | ? *');
  // Windows 设备名加扩展名后仍然保留。
  const stem = name.split('.', 1)[0].trimEnd();
  if (/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(stem))
    return t('库名不能使用 Windows 保留名称。');
}

export function validLibraryName(name: string): boolean {
  return !libraryNameError(name);
}

export function requireLibraryName(name: string): string {
  const error = libraryNameError(name);
  if (error) throw Error(error);
  return name;
}

export function validSharedId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}

export function readDirectoryIdentity(dir: string): string | undefined {
  const file = join(dir, MARKER);
  if (!existsSync(file)) return undefined;
  const meta = JSON.parse(readFileSync(file, 'utf8')) as { schemaVersion?: unknown; sharedId?: unknown };
  if (meta?.schemaVersion !== 1 || !validSharedId(meta.sharedId))
    throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  return meta.sharedId;
}

export function bindDirectory(dir: string, sharedId: string): void {
  const current = readDirectoryIdentity(dir);
  if (current === sharedId) return;
  if (current) throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  writeFileSync(join(dir, MARKER), JSON.stringify({ schemaVersion: 1, sharedId }), { flag: 'wx' });
}

/** 目标尚未创建时也要解析其上级的符号链接和 Windows 目录联接。 */
export function physicalPath(path: string): string {
  let root = resolve(path);
  const tail: string[] = [];
  while (!existsSync(root)) {
    const parent = dirname(root);
    if (root === parent) break;
    tail.unshift(basename(root));
    root = parent;
  }
  const full = resolve(existsSync(root) ? realpathSync.native(root) : root, ...tail);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

/** 新库不能放进其他库。旧版 data/libraries 是 data/library 的同级目录，保留该布局。 */
export function assertOutsideLibraries(root: string, legacyData?: string) {
  const target = physicalPath(root);
  const legacy = legacyData && physicalPath(legacyData);
  for (let dir = dirname(target); ; dir = dirname(dir)) {
    if (
      existsSync(join(dir, MARKER)) ||
      existsSync(join(dir, 'library.sqlite')) ||
      (existsSync(join(dir, 'library', 'library.sqlite')) &&
        !(dir === legacy && contains(join(dir, 'libraries'), target)))
    )
      throw Error(t('资料库目录重复或相互嵌套。'));
    if (dirname(dir) === dir) break;
  }
}

export function assertSeparateDirectories(left: string, right: string): void {
  const a = physicalPath(left);
  const b = physicalPath(right);
  if (contains(a, b) || contains(b, a)) throw Error(t('资料库目录重复或相互嵌套。'));
  const dbA = statSync(join(left, 'library.sqlite'), { bigint: true, throwIfNoEntry: false });
  if (!dbA) return;
  const dbB = statSync(join(right, 'library.sqlite'), { bigint: true, throwIfNoEntry: false });
  if (dbB && dbA.ino !== 0n && dbA.ino === dbB.ino && dbA.dev === dbB.dev) throw Error(t('资料库目录重复或相互嵌套。'));
}
