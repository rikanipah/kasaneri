/** 仅处理本机同一物理目录中被中断的替换。最后一次目录重命名为提交点，未知文件留在原处。 */
import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { t } from '../core/i18n';
import type { BackupLocations } from './backup-extras';

function invalid(): never {
  throw Error(t('资料库完整性校验失败。'));
}
function identity(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isDirectory() || !stat.ino) invalid();
  return [stat.dev, stat.ino, stat.birthtimeNs].join('-');
}
function pathFor(live: string) {
  return join(dirname(live), '.kn-replacing-' + basename(live) + '.json');
}
function external(live: string, extras?: BackupLocations, force = false) {
  if (!extras) return [];
  return [...(force ? [] : [join(extras.trash, 'assets')]), extras.conflicts].filter(path => {
    const normalized = resolve(path);
    return !normalized.startsWith(resolve(live) + sep);
  });
}
export function startReplacement(
  live: string,
  previous: string,
  prepared: string,
  extras?: BackupLocations,
  force = false,
) {
  const key = randomUUID();
  const before = identity(live),
    after = identity(prepared);
  if (!after) lstatSync(prepared);
  if (!before || !after || before === after) invalid();
  const paths = external(live, extras, force);
  const entries = paths.map(path => ({ path, before: identity(path), parent: identity(dirname(path)) }));
  const file = pathFor(live);
  writeFileSync(file, JSON.stringify({ key, live, before, after, previous: basename(previous), entries, force }), {
    flag: 'wx',
    flush: true,
  });
  return {
    key,
    finish() {
      try {
        unlinkSync(file);
      } catch {
        /* 已提交的目录在启动时复核。 */
      }
    },
  };
}

export function recoverReplacement(live: string, extras?: BackupLocations) {
  const file = pathFor(live);
  if (!existsSync(file)) return;
  const info = lstatSync(file);
  if (!info.isFile() || info.size > 32768) invalid();
  const data = JSON.parse(readFileSync(file, 'utf8'));
  if (
    data.live !== live ||
    !/^import-backup-[0-9TZ-]+-[a-f0-9]{8}$/.test(data.previous) ||
    !/^[a-f0-9-]{36}$/.test(data.key) ||
    !data.before ||
    !data.after ||
    !Array.isArray(data.entries)
  )
    invalid();
  const current = identity(live);
  const previous = join(dirname(live), data.previous);
  if (current === data.after || current === data.before) {
    unlinkSync(file);
    return;
  }
  if (current || identity(previous) !== data.before) invalid();
  const allowed = external(live, extras, data.force);
  for (const entry of data.entries) {
    if (!allowed.includes(entry.path)) invalid();
    const parent = dirname(entry.path);
    if (entry.parent && entry.parent !== identity(parent)) invalid();
    const old = join(parent, '.kn-previous-' + data.key);
    const active = identity(entry.path);
    if (active === entry.before) continue;
    if (entry.before && identity(old) !== entry.before) invalid();
    if (active) {
      if (!existsSync(join(entry.path, '.kn-restore-' + data.key))) invalid();
      renameSync(entry.path, join(parent, '.kn-interrupted-' + randomUUID()));
    }
    if (entry.before) renameSync(old, entry.path);
  }
  renameSync(previous, live);
  unlinkSync(file);
}
