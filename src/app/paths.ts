/** 解析运行目录，迁移资料库和本机状态文件的位置。 */
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function defaultDataDirectory(appDirectory: string): string {
  return process.platform === 'linux'
    ? linuxDataDirectory(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'))
    : join(appDirectory, 'data');
}

export function linuxDataDirectory(share: string): string {
  const primary = join(share, 'kasaneri');
  // 已有登记后只按原路径启动，不能用另一个旧目录替换失踪库。
  if (existsSync(join(share, 'state', 'libraries.json'))) return primary;
  for (const name of ['kasaneri', 'leafloop', 'incremental-reading']) {
    const data = join(share, name);
    if (existsSync(join(data, 'library', 'library.sqlite')) || existsSync(join(data, 'library.sqlite'))) return data;
  }
  return primary;
}

export function usesLibraryChooser(platform: NodeJS.Platform, override: string | undefined) {
  return !override && (platform === 'win32' || platform === 'linux');
}

export function migrateStateFiles(dataDir: string, stateDir: string): void {
  dataDir = resolve(dataDir);
  stateDir = resolve(stateDir);
  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    return;
  }
  for (const name of ['window-profile', 'sync-device-id']) {
    const source = join(dataDir, name),
      target = join(stateDir, name);
    if (!existsSync(target) && existsSync(source)) {
      try {
        renameSync(source, target);
      } catch {}
    }
  }
}

export function migrateLibraryFolder(dataDir: string, libraryDir: string): void {
  dataDir = resolve(dataDir);
  libraryDir = resolve(libraryDir);
  if (existsSync(join(libraryDir, 'library.sqlite'))) return;
  mkdirSync(libraryDir, { recursive: true });
  for (const name of [
    'library.sqlite',
    'library.sqlite-wal',
    'library.sqlite-shm',
    'history.sqlite',
    'history.sqlite-wal',
    'history.sqlite-shm',
    'fts.sqlite',
    'fts.sqlite-wal',
    'fts.sqlite-shm',
    'assets',
    'cache',
  ]) {
    const source = join(dataDir, name);
    if (existsSync(source)) {
      try {
        renameSync(source, join(libraryDir, name));
      } catch {}
    }
  }
}
