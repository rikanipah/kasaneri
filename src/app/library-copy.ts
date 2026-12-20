/** 跨盘移动先构建独立副本，逐项核对目录和文件字节。拒绝链接及特殊文件。 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { t } from '../core/i18n';

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function visit(source: string, target: string, copy: boolean) {
  const names = await readdir(source);
  if (!copy && JSON.stringify(names.sort()) !== JSON.stringify((await readdir(target)).sort()))
    throw Error(t('资料库完整性校验失败。'));
  for (const name of names) {
    const from = join(source, name);
    const to = join(target, name);
    const stat = await lstat(from);
    if (!copy && (await lstat(to)).isSymbolicLink()) throw Error(t('资料库完整性校验失败。'));
    if (stat.isDirectory()) {
      if (copy) await mkdir(to);
      await visit(from, to, copy);
    } else if (!stat.isFile()) throw Error(t('资料库完整性校验失败。'));
    else if (copy) await copyFile(from, to, constants.COPYFILE_EXCL);
    else if ((await digest(from)) !== (await digest(to))) throw Error(t('资料库完整性校验失败。'));
  }
}

export async function verifiedCopy(source: string, parent: string) {
  const stage = join(parent, '.kasaneri-copy-' + randomUUID());
  await mkdir(stage);
  try {
    await visit(source, stage, true);
    await visit(source, stage, false);
    return stage;
  } catch (error) {
    // 只清理本次独占创建且尚未发布的临时目录。
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
