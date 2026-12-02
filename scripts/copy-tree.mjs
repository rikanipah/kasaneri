import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export function copyTree(from, to) {
  if (statSync(from).isDirectory()) {
    rmSync(to, { recursive: true, force: true });
    mkdirSync(to, { recursive: true });
    for (const entry of readdirSync(from, { withFileTypes: true })) copyTree(join(from, entry.name), join(to, entry.name));
    return;
  }
  rmSync(to, { force: true });
  copyFileSync(from, to);
}
