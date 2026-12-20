/** 仅存放本机本代次已经核实的分叉。整库替换后不随快照迁移，不按时间决定覆盖方向。 */
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../core/i18n';

const file = 'recovery-forks.json';
const bad = () => Error(t('资料库完整性校验失败。'));

export function knownForks(dir: string, shared: string, local: string): string[] {
  const path = join(dir, file);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return [];
  if (!info.isFile() || info.size > 16384) throw bad();
  const record = JSON.parse(readFileSync(path, 'utf8'));
  if (record?.shared !== shared || record.local !== local) return [];
  const ids = record.ids;
  if (
    !Array.isArray(ids) ||
    ids.length > 128 ||
    ids.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || id === local)
  )
    throw bad();
  return ids;
}

export function rememberFork(dir: string, shared: string, local: string, remote: string) {
  const ids = knownForks(dir, shared, local);
  if (ids.includes(remote)) return;
  if (ids.length >= 128) throw bad();
  ids.push(remote);
  const temp = join(dir, file + '.' + randomUUID());
  writeFileSync(temp, JSON.stringify({ shared, local, ids }), { flag: 'wx', flush: true });
  try {
    renameSync(temp, join(dir, file));
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}
