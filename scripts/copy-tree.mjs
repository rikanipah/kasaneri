import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * 复制文件或整个目录（先删目标再写）。
 * 不用 `fs.cpSync`：这台机器上 `cpSync` 覆盖已存在文件会报 errno 0，
 * `{recursive:true}` 更会直接把 Node 进程打死（无输出、退出码 127）。
 * 这里用 copyFileSync 自己走一遍目录树，行为可预期。
 */
export function copyTree(from, to) {
  if (statSync(from).isDirectory()) {
    rmSync(to, { recursive: true, force: true });
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true }))
      copyTree(join(from, entry.name), join(to, entry.name));
    return;
  }
  rmSync(to, { force: true });
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}
