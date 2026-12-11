/** 多资料库注册表与自由路径解析：管理默认库与任意位置的多个独立资料库。 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { nextUniqueTitle } from '../core/card';
import { t } from '../core/i18n';
import type { LibraryEntry, LibraryRegistry } from '../core/model';

export const DEFAULT_LIBRARY_ID = 'default';

const REGISTRY_FILE = 'libraries.json';
const VALID_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;

function defaultRegistry(): LibraryRegistry {
  return {
    activeId: DEFAULT_LIBRARY_ID,
    libraries: [
      {
        id: DEFAULT_LIBRARY_ID,
        name: t('默认库'),
        createdAt: new Date().toISOString(),
      },
    ],
  };
}

function registryPath(stateDir: string): string {
  return join(resolve(stateDir), REGISTRY_FILE);
}

export function resolveLibraryPaths(
  dataDir: string,
  target: string | LibraryEntry,
): { libraryDir: string; trashDir: string } {
  const root = resolve(dataDir);
  if (typeof target !== 'string' && target.path && isAbsolute(target.path)) {
    const custom = resolve(target.path);
    if (existsSync(join(custom, 'library', 'library.sqlite'))) {
      return { libraryDir: join(custom, 'library'), trashDir: join(custom, 'trash') };
    }
    return { libraryDir: custom, trashDir: join(custom, 'trash') };
  }
  const id = typeof target === 'string' ? target : target.id;
  if (!id || id === DEFAULT_LIBRARY_ID) {
    return { libraryDir: join(root, 'library'), trashDir: join(root, 'trash') };
  }
  if (!VALID_ID.test(id)) throw Error(t('资料库标识无效。'));
  const base = join(root, 'libraries', id);
  return { libraryDir: base, trashDir: join(base, 'trash') };
}

export function readLibraryRegistry(stateDir: string): LibraryRegistry {
  const file = registryPath(stateDir);
  if (!existsSync(file)) return defaultRegistry();
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<LibraryRegistry>;
    const list: LibraryEntry[] = [];
    const seen = new Set<string>();
    for (const item of Array.isArray(raw.libraries) ? raw.libraries : []) {
      if (!item || typeof item.id !== 'string' || !VALID_ID.test(item.id) || seen.has(item.id)) continue;
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : t('默认库');
      const customPath =
        typeof item.path === 'string' && item.path.trim() && isAbsolute(item.path.trim())
          ? resolve(item.path.trim())
          : undefined;
      seen.add(item.id);
      list.push({
        id: item.id,
        name,
        ...(customPath ? { path: customPath } : {}),
        ...(typeof item.syncEnabled === 'boolean' ? { syncEnabled: item.syncEnabled } : {}),
        createdAt: typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : new Date().toISOString(),
      });
    }
    if (!seen.has(DEFAULT_LIBRARY_ID)) {
      list.unshift({ id: DEFAULT_LIBRARY_ID, name: t('默认库'), createdAt: new Date().toISOString() });
    }
    const activeId =
      typeof raw.activeId === 'string' && list.some(e => e.id === raw.activeId) ? raw.activeId : DEFAULT_LIBRARY_ID;
    return { activeId, libraries: list };
  } catch {
    return defaultRegistry();
  }
}

export function saveLibraryRegistry(stateDir: string, registry: LibraryRegistry): void {
  const dir = resolve(stateDir);
  mkdirSync(dir, { recursive: true });
  const file = registryPath(dir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(registry, null, 2), 'utf8');
  renameSync(tmp, file);
}

function generateLibraryId(existing: LibraryEntry[]): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const candidate = `lib-${randomBytes(4).toString('hex')}`;
    if (!existing.some(item => item.id === candidate)) return candidate;
  }
  throw Error(t('无法生成资料库标识。'));
}

export function createLibraryEntry(
  stateDir: string,
  dataDir: string,
  rawName: string,
  customPath?: string,
): { registry: LibraryRegistry; created: LibraryEntry } {
  const trimmed = rawName?.trim();
  if (!trimmed) throw Error(t('资料库名称不能为空。'));
  const registry = readLibraryRegistry(stateDir);
  const existingNames = new Set(registry.libraries.map(item => item.name));
  const name = nextUniqueTitle(trimmed, candidate => existingNames.has(candidate));
  const id = generateLibraryId(registry.libraries);
  const resolvedCustom = customPath?.trim() ? resolve(customPath.trim()) : undefined;
  if (resolvedCustom && !isAbsolute(resolvedCustom)) throw Error(t('请输入完整的资料库文件夹路径。'));
  const created: LibraryEntry = {
    id,
    name,
    ...(resolvedCustom ? { path: resolvedCustom } : {}),
    createdAt: new Date().toISOString(),
  };
  const { libraryDir } = resolveLibraryPaths(dataDir, created);
  mkdirSync(libraryDir, { recursive: true });
  const next: LibraryRegistry = {
    activeId: registry.activeId,
    libraries: [...registry.libraries, created],
  };
  saveLibraryRegistry(stateDir, next);
  return { registry: next, created };
}

/** 登记电脑上任意位置的资料库文件夹（已登记同路径则复用，不重复添加）。 */
export function registerLibraryAtPath(
  stateDir: string,
  dataDir: string,
  folderPath: string,
  rawName?: string,
  requireExisting = false,
): { registry: LibraryRegistry; entry: LibraryEntry } {
  if (!folderPath?.trim() || !isAbsolute(folderPath.trim())) {
    throw Error(t('请输入完整的资料库文件夹路径。'));
  }
  const full = resolve(folderPath.trim());
  if (existsSync(full) && !statSync(full).isDirectory()) {
    throw Error(t('所选位置是文件，请选择文件夹。'));
  }
  const hasDb = existsSync(join(full, 'library.sqlite')) || existsSync(join(full, 'library', 'library.sqlite'));
  if (requireExisting && !hasDb) {
    throw Error(t('所选文件夹中找不到 Kasaneri 资料库（library.sqlite）。'));
  }
  const registry = readLibraryRegistry(stateDir);
  const defaultLibDir = resolve(resolveLibraryPaths(dataDir, DEFAULT_LIBRARY_ID).libraryDir);
  const defaultRootDir = resolve(dataDir);
  const normalizedFull = full.toLowerCase();
  const matched = registry.libraries.find(item => {
    const paths = resolveLibraryPaths(dataDir, item);
    if (resolve(paths.libraryDir).toLowerCase() === normalizedFull) return true;
    if (item.path && resolve(item.path).toLowerCase() === normalizedFull) return true;
    if (
      item.id === DEFAULT_LIBRARY_ID &&
      (normalizedFull === defaultRootDir.toLowerCase() || normalizedFull === defaultLibDir.toLowerCase())
    ) {
      return true;
    }
    return false;
  });
  if (matched) return { registry, entry: matched };

  mkdirSync(full, { recursive: true });
  const baseName = rawName?.trim() || basename(full) || t('资料库');
  const existingNames = new Set(registry.libraries.map(item => item.name));
  const name = nextUniqueTitle(baseName, candidate => existingNames.has(candidate));
  const entry: LibraryEntry = {
    id: generateLibraryId(registry.libraries),
    name,
    path: full,
    createdAt: new Date().toISOString(),
  };
  const next: LibraryRegistry = {
    activeId: registry.activeId,
    libraries: [...registry.libraries, entry],
  };
  saveLibraryRegistry(stateDir, next);
  return { registry: next, entry };
}

export function renameLibraryEntry(
  stateDir: string,
  id: string,
  rawName: string,
): { registry: LibraryRegistry; entry: LibraryEntry } {
  const trimmed = rawName?.trim();
  if (!trimmed) throw Error(t('资料库名称不能为空。'));
  const registry = readLibraryRegistry(stateDir);
  const target = registry.libraries.find(item => item.id === id);
  if (!target) throw Error(t('资料库不存在。'));
  const otherNames = new Set(registry.libraries.filter(item => item.id !== id).map(item => item.name));
  const name = nextUniqueTitle(trimmed, candidate => otherNames.has(candidate));
  const entry: LibraryEntry = { ...target, name };
  const next: LibraryRegistry = {
    activeId: registry.activeId,
    libraries: registry.libraries.map(item => (item.id === id ? entry : item)),
  };
  saveLibraryRegistry(stateDir, next);
  return { registry: next, entry };
}

export function removeLibraryEntry(stateDir: string, dataDir: string, id: string): LibraryRegistry {
  if (id === DEFAULT_LIBRARY_ID) throw Error(t('默认库不能删除。'));
  const registry = readLibraryRegistry(stateDir);
  if (registry.activeId === id) throw Error(t('不能删除当前正在使用的资料库，请先切换到其他资料库。'));
  const target = registry.libraries.find(item => item.id === id);
  if (!target) throw Error(t('资料库不存在。'));
  // 仅清理应用托管目录（data/libraries/<id>）；外部自由路径只从清单移除，避免误删用户自选文件夹
  if (!target.path) {
    const { libraryDir } = resolveLibraryPaths(dataDir, target);
    if (existsSync(libraryDir)) rmSync(libraryDir, { recursive: true, force: true });
  }
  const next: LibraryRegistry = {
    activeId: registry.activeId,
    libraries: registry.libraries.filter(item => item.id !== id),
  };
  saveLibraryRegistry(stateDir, next);
  return next;
}

export function setActiveLibrary(stateDir: string, id: string): LibraryRegistry {
  const registry = readLibraryRegistry(stateDir);
  if (!registry.libraries.some(item => item.id === id)) throw Error(t('资料库不存在。'));
  const next: LibraryRegistry = { activeId: id, libraries: registry.libraries };
  saveLibraryRegistry(stateDir, next);
  return next;
}

/** 判定指定资料库是否允许参与同步（未显式关闭时默认允许，兼容旧注册表）。 */
export function isLibrarySyncEnabled(registry: LibraryRegistry, id?: string): boolean {
  const targetId = id || registry.activeId;
  const entry = registry.libraries.find(item => item.id === targetId);
  return entry ? entry.syncEnabled !== false : true;
}

/** 设置指定资料库是否参与多端同步，并持久化到注册表。 */
export function setLibrarySyncEnabled(
  stateDir: string,
  id: string,
  enabled: boolean,
): { registry: LibraryRegistry; entry: LibraryEntry } {
  const registry = readLibraryRegistry(stateDir);
  const target = registry.libraries.find(item => item.id === id);
  if (!target) throw Error(t('资料库不存在。'));
  const entry: LibraryEntry = { ...target, syncEnabled: Boolean(enabled) };
  const next: LibraryRegistry = {
    activeId: registry.activeId,
    libraries: registry.libraries.map(item => (item.id === id ? entry : item)),
  };
  saveLibraryRegistry(stateDir, next);
  return { registry: next, entry };
}
