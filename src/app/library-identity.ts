/** 资料库目录身份与物理路径比较。目录标记不包含设备、连接设置和授权信息。 */
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { t } from '../core/i18n';

const MARKER = '.kasaneri-identity.json';

export function validLibraryName(name: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name);
}

export function requireLibraryName(name: string): string {
  if (!validLibraryName(name)) throw Error(t('库名请使用英文字母、数字、短横线或下划线，不能使用系统保留名。'));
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
