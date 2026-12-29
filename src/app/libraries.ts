/** 多资料库注册表、物理路径与命名库的生命周期。 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { eraseNamedLibrary } from './library-erasure';
import { markPendingLibrary, pendingLibraryId } from '../data/pending-library';
import { callRustDomain } from '../core/rust-core';
import { t } from '../core/i18n';
import type { LibraryEntry, LibraryRegistry } from '../core/model';
import {
  assertOutsideLibraries,
  assertSeparateDirectories,
  bindDirectory,
  physicalPath,
  libraryLabel,
  readDirectoryIdentity,
  requireLibraryName,
  validDirectoryLeaf,
  requireDirectoryLeaf,
  validSharedId,
} from './library-identity';

// 仅本机记录已移除登记的关闭选择，不能写入随资料库移动的身份文件。
type LocalRegistry = LibraryRegistry & { detachedSyncOff?: string[]; legacyRoot?: string; firstRemoved?: true };

export const DEFAULT_LIBRARY_ID = 'default';
const VALID_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const registryPath = (stateDir: string) => join(resolve(stateDir), 'libraries.json');
export const hasLibraryRegistry = (stateDir: string) => existsSync(registryPath(stateDir));

function invalidRegistry(): never {
  throw Error(t('资料库注册表无效，已保留原文件。'));
}

/** 旧版不含共享标识。先保存原文再原子替换，后续读取不再写盘。 */
export function readLibraryRegistry(stateDir: string, persistLegacy = true): LocalRegistry {
  const file = registryPath(stateDir);
  const original = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  let raw: {
    schemaVersion?: number;
    activeId?: string;
    libraries: Partial<LibraryEntry>[];
    detachedSyncOff?: unknown;
    legacyRoot?: unknown;
    firstRemoved?: unknown;
  };
  try {
    raw = original === undefined ? { libraries: [] } : JSON.parse(original);
  } catch {
    return invalidRegistry();
  }
  if (!raw || !Array.isArray(raw.libraries) || ![undefined, 1, 2].includes(raw.schemaVersion)) invalidRegistry();
  const legacy = raw.schemaVersion !== 2;
  const ids = new Set<string>();
  const shared = new Set<string>();
  const libraries: LibraryEntry[] = [];
  for (const item of raw.libraries) {
    if (!item || typeof item.id !== 'string' || !VALID_ID.test(item.id) || ids.has(item.id)) invalidRegistry();
    if (item.path !== undefined && (typeof item.path !== 'string' || !isAbsolute(item.path))) invalidRegistry();
    if (item.syncEnabled !== undefined && typeof item.syncEnabled !== 'boolean') invalidRegistry();
    if (item.displayName !== undefined) item.displayName = libraryLabel(item.displayName);
    const sharedId = item.sharedId ?? (legacy ? randomUUID() : undefined);
    if (!validSharedId(sharedId) || shared.has(sharedId)) invalidRegistry();
    const name = typeof item.name === 'string' && item.name.trim() ? item.name : item.id;
    if (
      item.layout !== undefined &&
      (item.layout !== 'named' || !item.path || !validDirectoryLeaf(name) || basename(item.path) !== name)
    )
      invalidRegistry();
    ids.add(item.id);
    shared.add(sharedId);
    libraries.push({ ...item, id: item.id, sharedId, name, createdAt: item.createdAt || new Date().toISOString() });
  }
  if (raw.firstRemoved !== undefined) {
    if (
      raw.firstRemoved !== true ||
      legacy ||
      ids.has(DEFAULT_LIBRARY_ID) ||
      raw.legacyRoot !== undefined ||
      libraries.some(item => !item.path)
    )
      invalidRegistry();
  } else if (!ids.has(DEFAULT_LIBRARY_ID)) {
    if (!legacy) invalidRegistry();
    libraries.unshift({
      id: DEFAULT_LIBRARY_ID,
      sharedId: randomUUID(),
      name: 'total',
      createdAt: new Date().toISOString(),
    });
  }
  const activeId = raw.activeId ?? DEFAULT_LIBRARY_ID;
  if (!libraries.some(entry => entry.id === activeId)) invalidRegistry();
  const registry: LocalRegistry = { schemaVersion: 2, activeId, libraries };
  if (raw.firstRemoved) registry.firstRemoved = true;
  if (raw.legacyRoot !== undefined) {
    if (
      typeof raw.legacyRoot !== 'string' ||
      !isAbsolute(raw.legacyRoot) ||
      libraries.find(item => item.id === DEFAULT_LIBRARY_ID)?.path
    )
      invalidRegistry();
    registry.legacyRoot = raw.legacyRoot;
  }
  const detached = raw.detachedSyncOff;
  if (detached !== undefined) {
    if (!Array.isArray(detached) || !detached.every(validSharedId) || detached.some(id => shared.has(id)))
      invalidRegistry();
    registry.detachedSyncOff = [...new Set(detached)];
  }
  if (legacy && persistLegacy) {
    if (original !== undefined) {
      const backup = file + '.v1.bak';
      if (!existsSync(backup)) writeFileSync(backup, original, { flag: 'wx' });
      else if (readFileSync(backup, 'utf8') !== original)
        writeFileSync(backup + '.' + randomUUID(), original, { flag: 'wx' });
    }
    saveLibraryRegistry(stateDir, registry);
  }
  return registry;
}

export function saveLibraryRegistry(stateDir: string, registry: LibraryRegistry): void {
  mkdirSync(stateDir, { recursive: true });
  const file = registryPath(stateDir);
  const tmp = file + '.' + process.pid + '.tmp';
  writeFileSync(tmp, JSON.stringify(registry, null, 2), 'utf8');
  renameSync(tmp, file);
}

export function saveEntry(stateDir: string, registry: LocalRegistry, entry: LibraryEntry) {
  const next = { ...registry, libraries: registry.libraries.slice() };
  if (registry.detachedSyncOff?.includes(entry.sharedId)) {
    entry = { ...entry, syncEnabled: entry.syncEnabled ?? false };
    next.detachedSyncOff = registry.detachedSyncOff.filter(id => id !== entry.sharedId);
    if (!next.detachedSyncOff.length) delete next.detachedSyncOff;
  }
  const { libraries } = next;
  const index = libraries.findIndex(item => item.id === entry.id);
  if (index < 0) libraries.push(entry);
  else libraries[index] = entry;
  saveLibraryRegistry(stateDir, next);
  return { registry: next, entry };
}

function findEntry(registry: LibraryRegistry, id: string) {
  const target = registry.libraries.find(item => item.id === id);
  if (!target) throw Error(t('资料库不存在。'));
  return target;
}

export function resolveLibraryPaths(dataDir: string, target: string | LibraryEntry) {
  const root = resolve(dataDir);
  const id = typeof target === 'string' ? target : target.id;
  if (!VALID_ID.test(id)) throw Error(t('资料库标识无效。'));
  if (typeof target !== 'string' && target.path) {
    const custom = resolve(target.path);
    const nested = target.layout === 'named' || existsSync(join(custom, 'library', 'library.sqlite'));
    return { libraryDir: nested ? join(custom, 'library') : custom, trashDir: join(custom, 'trash') };
  }
  if (id === DEFAULT_LIBRARY_ID) return { libraryDir: join(root, 'library'), trashDir: join(root, 'trash') };
  const base = join(root, 'libraries', id);
  return { libraryDir: base, trashDir: join(base, 'trash') };
}

export function rootOf(dataDir: string, entry: LibraryEntry) {
  return entry.path ?? resolveLibraryPaths(dataDir, entry).libraryDir;
}

export function assertAvailable(dataDir: string, registry: LibraryRegistry, root: string, except?: string) {
  for (const item of registry.libraries) {
    if (item.id === except) continue;
    assertSeparateDirectories(root, rootOf(dataDir, item));
    const dbDir = resolveLibraryPaths(dataDir, item).libraryDir;
    if (dbDir !== rootOf(dataDir, item)) assertSeparateDirectories(root, dbDir);
  }
}

/** 所有可能写入或删除目标库的操作，在使用前复核身份和路径。 */
export function checkedLibraryLocation(dataDir: string, registry: LocalRegistry, id: string) {
  const entry = findEntry(registry, id);
  const root = rootOf(dataDir, entry);
  const paths = resolveLibraryPaths(dataDir, entry);
  assertAvailable(dataDir, registry, root, id);
  if (paths.libraryDir !== root) assertAvailable(dataDir, registry, paths.libraryDir, id);
  if (entry.id === DEFAULT_LIBRARY_ID && registry.legacyRoot) {
    if (!existsSync(join(paths.libraryDir, 'library.sqlite'))) throw Error(t('库目录不存在，请重新打开正确的资料库。'));
    if (
      physicalPath(dataDir) !== physicalPath(registry.legacyRoot) ||
      readDirectoryIdentity(paths.libraryDir) !== entry.sharedId
    )
      throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  }
  if (entry.layout === 'named') {
    if (!existsSync(paths.libraryDir)) throw Error(t('库目录不存在，请重新打开正确的资料库。'));
    if (readDirectoryIdentity(root) !== entry.sharedId) throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  }
  return paths;
}

/** 需要访问数据库时，只有明确登记为首次建库的目录才能缺少主文件。 */
export function checkedLibraryPaths(dataDir: string, registry: LocalRegistry, id: string) {
  const paths = checkedLibraryLocation(dataDir, registry, id);
  const entry = findEntry(registry, id);
  if ((entry.path || id !== DEFAULT_LIBRARY_ID) && !existsSync(join(paths.libraryDir, 'library.sqlite'))) {
    const firstOpen = entry.layout === 'named' && pendingLibraryId(paths.libraryDir) === entry.sharedId;
    if (!firstOpen) throw Error(t('所选文件夹中找不到 Kasaneri 资料库（library.sqlite）。'));
  }
  return paths;
}

/** 首次引导选择的空目录本身就是库根目录，已存在的旧库不在这里改名。 */
export function initializeNamedDefault(stateDir: string, dataDir: string) {
  const registry = readLibraryRegistry(stateDir);
  const entry = findEntry(registry, DEFAULT_LIBRARY_ID);
  const name = requireDirectoryLeaf(dataDir);
  const sharedId = readDirectoryIdentity(dataDir) ?? randomUUID();
  assertAvailable(dataDir, registry, dataDir, entry.id);
  assertSeparateDirectories(dataDir, stateDir);
  if (
    registry.libraries.some(
      item => item.id !== entry.id && (item.sharedId === sharedId || item.name.toLowerCase() === name.toLowerCase()),
    )
  )
    throw Error(t('资料库名称或目录已存在。'));
  mkdirSync(join(dataDir, 'library'), { recursive: true });
  bindDirectory(dataDir, sharedId);
  return saveEntry(stateDir, registry, { ...entry, name, sharedId, layout: 'named', path: dataDir });
}

export function managedLibraryParent(dataDir: string, registry: LibraryRegistry) {
  return join(
    !registry.libraries.some(item => item.id === DEFAULT_LIBRARY_ID && item.layout !== 'named')
      ? dirname(dataDir)
      : dataDir,
    'libraries',
  );
}

function uniqueName(registry: LibraryRegistry, name: string, parent: string, except?: string) {
  requireLibraryName(name);
  if (
    registry.libraries.some(item => item.id !== except && item.name.toLowerCase() === name.toLowerCase()) ||
    existsSync(join(parent, name))
  )
    throw Error(t('资料库名称或目录已存在。'));
  return join(parent, name);
}

function newEntry(name: string, path: string, sharedId: string = randomUUID()): LibraryEntry {
  return { id: 'lib-' + randomBytes(12).toString('hex'), sharedId, name, path, createdAt: new Date().toISOString() };
}

export function createLibraryEntry(
  stateDir: string,
  dataDir: string,
  rawName: string,
  customParent?: string,
  invitedId?: string,
) {
  const { registry, created } = prepareLibraryDirectory(stateDir, dataDir, rawName, customParent, invitedId);
  markPendingLibrary(join(rootOf(dataDir, created), 'library'), created.sharedId);
  return { registry: saveEntry(stateDir, registry, created).registry, created };
}

export function dedupeLibraryLabel(
  registry: Pick<LibraryRegistry, 'libraries'>,
  rawLabel: string,
  exceptId?: string,
  parentDir?: string,
  directory = false,
): string {
  const base = rawLabel.trim();
  const names = registry.libraries
    .filter(item => item.id !== exceptId)
    .flatMap(item => [item.name, item.displayName ?? '']);
  if (parentDir && existsSync(parentDir)) names.push(...readdirSync(parentDir));
  return callRustDomain<string>('uniqueLibraryLabel', { desired: base, existing: names, directory });
}

/** 接受共享邀请时，若用户选择的是空文件夹则直接作为存放路径，非空文件夹则在其中按库名建子目录。重名自动追加 (数字) 后缀。 */
export function createLibraryAtPath(
  stateDir: string,
  dataDir: string,
  rawName: string,
  targetPath: string,
  invitedId?: string,
) {
  const baseLabel = requireLibraryName(rawName);
  const current = readLibraryRegistry(stateDir);
  const resolved = resolve(targetPath);
  const useDirect = existsSync(resolved) && statSync(resolved).isDirectory() && readdirSync(resolved).length === 0;
  const label = dedupeLibraryLabel(current, baseLabel, undefined, useDirect ? undefined : resolved);
  if (!useDirect) return createLibraryEntry(stateDir, dataDir, label, resolved, invitedId);
  const { registry, created } = prepareLibraryDirectory(
    stateDir,
    dataDir,
    { root: resolved, existingEmpty: true },
    undefined,
    invitedId,
  );
  if (label !== created.name) created.displayName = label;
  markPendingLibrary(join(rootOf(dataDir, created), 'library'), created.sharedId);
  return { registry: saveEntry(stateDir, registry, created).registry, created };
}

export function prepareLibraryDirectory(
  stateDir: string,
  dataDir: string,
  target: string | { root: string; existingEmpty: boolean },
  customParent?: string,
  invitedId?: string,
) {
  const selected = typeof target === 'object' ? target : undefined;
  const name = typeof target === 'string' ? requireLibraryName(target) : requireDirectoryLeaf(target.root);
  if (customParent !== undefined && !isAbsolute(customParent)) throw Error(t('请输入完整的资料库文件夹路径。'));
  const registry = readLibraryRegistry(stateDir);
  if (
    invitedId !== undefined &&
    (!validSharedId(invitedId) || registry.libraries.some(entry => entry.sharedId === invitedId))
  )
    throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  const parent = selected ? dirname(selected.root) : resolve(customParent ?? managedLibraryParent(dataDir, registry));
  const root = selected ? selected.root : uniqueName(registry, name, parent);
  assertOutsideLibraries(
    root,
    registry.libraries.some(item => item.id === DEFAULT_LIBRARY_ID && !item.path) ? dataDir : undefined,
  );
  assertAvailable(dataDir, registry, root);
  assertSeparateDirectories(root, stateDir);
  const created: LibraryEntry = {
    ...newEntry(name, root, invitedId),
    layout: 'named',
    managed: !selected && !customParent,
  };
  // 明确接受新邀请并新建库时，沿用接受邀请的同步选择。
  if (invitedId && registry.detachedSyncOff?.includes(invitedId)) created.syncEnabled = true;
  mkdirSync(parent, { recursive: true });
  if (selected?.existingEmpty) {
    if (readdirSync(root).length) throw Error(t('资料库名称或目录已存在。'));
  } else mkdirSync(root);
  mkdirSync(join(root, 'library'));
  bindDirectory(root, created.sharedId);
  return { registry, created };
}

export function registerLibraryAtPath(
  stateDir: string,
  dataDir: string,
  folderPath: string,
  _rawName?: string,
  requireExisting = false,
) {
  if (!folderPath?.trim() || !isAbsolute(folderPath.trim())) throw Error(t('请输入完整的资料库文件夹路径。'));
  let full = resolve(folderPath.trim());
  if (existsSync(full) && !statSync(full).isDirectory()) throw Error(t('所选位置是文件，请选择文件夹。'));
  if (basename(full) === 'library' && readDirectoryIdentity(dirname(full))) full = dirname(full);
  const nested = existsSync(join(full, 'library', 'library.sqlite'));
  if (requireExisting && !nested && !existsSync(join(full, 'library.sqlite')))
    throw Error(t('所选文件夹中找不到 Kasaneri 资料库（library.sqlite）。'));
  const registry = readLibraryRegistry(stateDir);
  const key = physicalPath(full);
  const actual = nested ? physicalPath(join(full, 'library')) : key;
  const match = registry.libraries.find(
    item =>
      physicalPath(rootOf(dataDir, item)) === key ||
      physicalPath(resolveLibraryPaths(dataDir, item).libraryDir) === actual ||
      (item.id === DEFAULT_LIBRARY_ID && !item.path && key === physicalPath(dataDir)),
  );
  if (match) {
    checkedLibraryPaths(dataDir, registry, match.id);
    return { registry, entry: match };
  }
  const sharedId = readDirectoryIdentity(full);
  const prior = registry.libraries.find(item => item.sharedId === sharedId);
  if (prior && (prior.layout !== 'named' || existsSync(rootOf(dataDir, prior)) || prior.id === registry.activeId))
    throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  const name = requireDirectoryLeaf(full);
  assertAvailable(dataDir, registry, full, prior?.id);
  if (nested) assertAvailable(dataDir, registry, join(full, 'library'), prior?.id);
  assertSeparateDirectories(full, stateDir);
  const deduped = dedupeLibraryLabel(registry, name, prior?.id);
  const entry: LibraryEntry = prior
    ? { ...prior, path: full, name, ...(deduped !== name ? { displayName: deduped } : {}), managed: false }
    : { ...newEntry(name, full, sharedId), ...(deduped !== name ? { displayName: deduped } : {}) };
  if (sharedId) {
    if (!nested) throw Error(t('库目录不存在，请重新打开正确的资料库。'));
    entry.layout = 'named';
  }
  mkdirSync(full, { recursive: true });
  return saveEntry(stateDir, registry, entry);
}

export function previewLibraryMigration(stateDir: string, dataDir: string, id: string, name: string) {
  const registry = readLibraryRegistry(stateDir);
  const entry = findEntry(registry, id);
  const source = checkedLibraryPaths(dataDir, registry, id);
  const parent = entry.path ? dirname(entry.path) : join(dataDir, 'libraries');
  const target = uniqueName(registry, name, parent, id);
  assertAvailable(dataDir, registry, target, id);
  assertSeparateDirectories(target, source.libraryDir);
  assertSeparateDirectories(target, stateDir);
  return { source, target, sharedId: entry.sharedId };
}

export function renameLibraryEntry(
  stateDir: string,
  id: string,
  rawName: string,
  dataDir = join(dirname(stateDir), 'data'),
) {
  const registry = readLibraryRegistry(stateDir);
  const target = findEntry(registry, id);
  const name = requireLibraryName(rawName);
  if (target.layout !== 'named' || !target.path) throw Error(t('旧库迁移预览'));
  if (name === target.name) return { registry, entry: target };
  checkedLibraryPaths(dataDir, registry, id);
  const path = uniqueName(registry, name, dirname(target.path), id);
  assertAvailable(dataDir, registry, path, id);
  assertSeparateDirectories(path, stateDir);
  renameSync(target.path, path);
  try {
    return saveEntry(stateDir, registry, { ...target, name, path });
  } catch (error) {
    renameSync(path, target.path);
    throw error;
  }
}

export function removeLibraryEntry(
  stateDir: string,
  dataDir: string,
  id: string,
  mode: 'detach' | 'delete' = 'detach',
  expected?: Pick<LibraryEntry, 'sharedId' | 'path'>,
): LibraryRegistry {
  const registry = readLibraryRegistry(stateDir);
  const target = findEntry(registry, id);
  if (id === DEFAULT_LIBRARY_ID && target.layout !== 'named') throw Error(t('默认库不能删除。'));
  if (registry.activeId === id) throw Error(t('不能删除当前正在使用的资料库，请先切换到其他资料库。'));
  if (mode !== 'detach' && mode !== 'delete') throw Error(t('无效请求。'));
  if (expected && (target.sharedId !== expected.sharedId || target.path !== expected.path))
    throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  if (!target.path) checkedLibraryPaths(dataDir, registry, id);
  const next: LocalRegistry = { ...registry, libraries: registry.libraries.filter(item => item.id !== id) };
  if (id === DEFAULT_LIBRARY_ID) {
    if (next.libraries.some(item => !item.path)) throw Error(t('默认库不能删除。'));
    next.firstRemoved = true;
  }
  if (target.syncEnabled === false) next.detachedSyncOff = [...(registry.detachedSyncOff ?? []), target.sharedId];
  const commit = () => saveLibraryRegistry(stateDir, next);
  if (mode === 'delete') {
    checkedLibraryPaths(dataDir, registry, id);
    if (target.layout !== 'named' || !target.path) throw Error(t('资料库身份不一致，请检查原目录和副本。'));
    assertSeparateDirectories(target.path, stateDir);
    assertOutsideLibraries(
      target.path,
      registry.libraries.some(item => item.id === DEFAULT_LIBRARY_ID && !item.path) ? dataDir : undefined,
    );
    eraseNamedLibrary(target.path, target.sharedId, commit);
  } else commit();
  return next;
}

export function setActiveLibrary(stateDir: string, id: string): LibraryRegistry {
  const registry = readLibraryRegistry(stateDir);
  findEntry(registry, id);
  const next = { ...registry, activeId: id };
  saveLibraryRegistry(stateDir, next);
  return next;
}

export function isLibrarySyncEnabled(registry: LibraryRegistry, id = registry.activeId): boolean {
  const entry = registry.libraries.find(item => item.id === id);
  return entry ? entry.syncEnabled !== false : false;
}

export function setLibrarySyncEnabled(stateDir: string, id: string, enabled: boolean) {
  const registry = readLibraryRegistry(stateDir);
  return saveEntry(stateDir, registry, { ...findEntry(registry, id), syncEnabled: Boolean(enabled) });
}

export function setLibrarySyncGroup(stateDir: string, id: string, rawGroup: string) {
  const registry = readLibraryRegistry(stateDir);
  const entry = { ...findEntry(registry, id) };
  const group = rawGroup.trim().slice(0, 80);
  if (group) entry.syncGroup = group;
  else delete entry.syncGroup;
  return saveEntry(stateDir, registry, entry);
}
