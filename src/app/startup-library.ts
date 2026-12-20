/** 首次选库与已有库启动共用的路径判定，保持 Electron 窗口之外可单测。 */
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { t } from '../core/i18n';
import {
  bindDirectory,
  assertOutsideLibraries,
  assertSeparateDirectories,
  physicalPath,
  libraryLabel,
  readDirectoryIdentity,
  requireLibraryName,
  numberedLibraryName,
  validLibraryName,
} from './library-identity';
import {
  DEFAULT_LIBRARY_ID,
  checkedLibraryPaths,
  hasLibraryRegistry,
  initializeNamedDefault,
  readLibraryRegistry,
  registerLibraryAtPath,
  resolveLibraryPaths,
  saveLibraryRegistry,
  setActiveLibrary,
} from './libraries';
import { migrateLibraryFolder, migrateStateFiles } from './paths';
import { readSnapshotSchemaVersion } from './snapshot-schema';
import { recoverReplacement } from './restore-journal';
import { backupLocations } from './backup-extras';

export type StartupConfiguration = {
  dataDir: string;
  initialOptions?: { backup: boolean; sync: boolean };
  initialSharedId?: string;
  displayName?: string;
  legacyEmpty?: boolean;
};

export function onboardingDefaults(root: string) {
  const path = dirname(root);
  const base = validLibraryName(basename(root)) ? basename(root) : 'Study-01';
  let name = base;
  for (let i = 2; existsSync(join(path, name)); i++) {
    name = numberedLibraryName(base, i);
  }
  return { path, name };
}

export function existingLibrary(directory: string): string | undefined {
  return [join(directory, 'library', 'library.sqlite'), join(directory, 'library.sqlite')].find(existsSync);
}

/** 新建选父目录；打开选已有库。旧引导没有 mode，仍允许输入空目录或完整的新库根路径。 */
export function validateLibraryChoice(input: unknown, stateDir: string): StartupConfiguration {
  const values = input as {
    displayName?: unknown;
    mode?: unknown;
    name?: unknown;
    path?: unknown;
    backup?: unknown;
    sync?: unknown;
  } | null;
  if (!values || typeof values.path !== 'string' || !isAbsolute(values.path.trim()))
    throw Error(t('请输入完整的资料库文件夹路径。'));
  const { mode } = values;
  if (mode !== undefined && mode !== 'open' && mode !== 'create') throw Error(t('无效请求。'));
  const selected = resolve(values.path.trim());
  if (existsSync(selected) && !statSync(selected).isDirectory()) throw Error(t('所选位置是文件，请选择文件夹。'));
  let dataDir = selected;
  if (mode === 'create') {
    const name = requireLibraryName(typeof values.name === 'string' ? values.name : '');
    dataDir = join(selected, name);
    if (existsSync(dataDir)) throw Error(t('资料库名称或目录已存在。'));
  } else if (basename(selected) === 'library' && readDirectoryIdentity(dirname(selected))) {
    dataDir = dirname(selected);
  }
  assertSeparateDirectories(dataDir, stateDir);
  const database = existingLibrary(dataDir);
  if (database) {
    if (mode === 'create') throw Error(t('资料库名称或目录已存在。'));
    readSnapshotSchemaVersion(database);
    return { dataDir };
  }
  if (mode === 'open') throw Error(t('所选文件夹中找不到 Kasaneri 资料库（library.sqlite）。'));
  if (existsSync(dataDir) && readdirSync(dataDir).length)
    throw Error(t('请选择空文件夹，或选择已有的 Kasaneri 资料库。'));
  requireLibraryName(basename(dataDir));
  assertOutsideLibraries(dataDir);
  return {
    dataDir,
    ...(values.displayName ? { displayName: libraryLabel(values.displayName) } : {}),
    initialOptions: { backup: values.backup === true, sync: values.sync === true },
    ...(mode === undefined && existsSync(dataDir) ? { legacyEmpty: true } : {}),
  };
}

export async function prepareLibraryStartup(
  stateDir: string,
  baseDir: string,
  saved: StartupConfiguration | null,
  choose?: () => Promise<StartupConfiguration | null>,
) {
  let dataDir = saved?.dataDir ?? baseDir;
  // 不生成 total 条目、不迁移扁平库、不创建 library 子目录，直到确认已有库或用户明确提交。
  const preview = readLibraryRegistry(stateDir, false);
  if (preview.legacyRoot && choose && !saved) dataDir = preview.legacyRoot;
  const active = preview.libraries.find(entry => entry.id === preview.activeId)!;
  for (const entry of preview.libraries) {
    const paths = resolveLibraryPaths(dataDir, entry);
    recoverReplacement(paths.libraryDir, backupLocations(entry, stateDir, dataDir, paths.trashDir));
  }
  const activeDir = resolveLibraryPaths(dataDir, active).libraryDir;
  const legacyDefault = active.id === DEFAULT_LIBRARY_ID && !active.path;
  const found = existsSync(join(activeDir, 'library.sqlite')) || (legacyDefault && !!existingLibrary(dataDir));
  if (legacyDefault && preview.legacyRoot) checkedLibraryPaths(dataDir, preview, active.id);
  let chosen: StartupConfiguration | null = null;
  if (saved?.initialOptions !== undefined) {
    // 只有本次初设登记的同一命名库才能继续写入备份与同步设置。
    const options = saved.initialOptions;
    if (
      !options ||
      typeof options.backup !== 'boolean' ||
      typeof options.sync !== 'boolean' ||
      active.id !== DEFAULT_LIBRARY_ID ||
      active.layout !== 'named' ||
      !active.path ||
      physicalPath(dataDir) !== physicalPath(active.path) ||
      readDirectoryIdentity(dataDir) !== active.sharedId ||
      (saved.initialSharedId !== undefined && saved.initialSharedId !== active.sharedId)
    )
      throw Error(t('资料库身份不一致，请检查原目录和副本。'));
    checkedLibraryPaths(dataDir, preview, active.id);
    if (found) readSnapshotSchemaVersion(join(activeDir, 'library.sqlite'));
    else if (saved.initialSharedId !== active.sharedId || readdirSync(activeDir).length)
      throw Error(t('库目录不存在，请重新打开正确的资料库。'));
  } else if (!found && (choose || saved || hasLibraryRegistry(stateDir))) {
    // 已登记库丢失时保留注册表与资料，不让首次建库流程接管这个身份。
    if (!choose || saved || hasLibraryRegistry(stateDir)) throw Error(t('库目录不存在，请重新打开正确的资料库。'));
    chosen = await choose();
    if (!chosen) return null;
    if (hasLibraryRegistry(stateDir)) throw Error(t('资料库名称或目录已存在。'));
    dataDir = chosen.dataDir;
    assertSeparateDirectories(dataDir, stateDir);
    if (chosen.initialOptions) {
      requireLibraryName(basename(dataDir));
      assertOutsideLibraries(dataDir);
      if (chosen.legacyEmpty) {
        if (readdirSync(dataDir).length) throw Error(t('资料库名称或目录已存在。'));
      } else {
        mkdirSync(dirname(dataDir), { recursive: true });
        mkdirSync(dataDir);
      }
    } else if (!existingLibrary(dataDir)) {
      throw Error(t('所选文件夹中找不到 Kasaneri 资料库（library.sqlite）。'));
    }
  }
  if (!preview.firstRemoved && (chosen || saved)) migrateStateFiles(dataDir, stateDir);
  // 仅对确有旧平铺文件的目录执行迁移，避免打开其他活动库时顺带创建空库。
  if (legacyDefault && existsSync(join(dataDir, 'library.sqlite'))) {
    migrateLibraryFolder(dataDir, join(dataDir, 'library'));
    if (!existsSync(join(dataDir, 'library', 'library.sqlite')))
      throw Error(t('库目录不存在，请重新打开正确的资料库。'));
  }
  if (chosen) {
    const { entry } =
      chosen.initialOptions || readDirectoryIdentity(dataDir)
        ? initializeNamedDefault(stateDir, dataDir)
        : registerLibraryAtPath(stateDir, dataDir, dataDir, undefined, true);
    const activated = setActiveLibrary(stateDir, entry.id);
    if (chosen.initialOptions && chosen.displayName) {
      activated.libraries.find(item => item.id === entry.id)!.displayName = chosen.displayName;
      saveLibraryRegistry(stateDir, activated);
    }
    if (chosen.initialOptions)
      chosen = { dataDir, initialOptions: chosen.initialOptions, initialSharedId: entry.sharedId };
  }
  const registry = readLibraryRegistry(stateDir);
  const entry = registry.libraries.find(item => item.id === registry.activeId)!;
  const paths = checkedLibraryPaths(dataDir, registry, entry.id);
  // 已有旧库沿用原布局。首次核验后将本机根路径和库内身份绑定，后台打开也使用同一检查。
  if (choose && entry.id === DEFAULT_LIBRARY_ID && !entry.path && !registry.legacyRoot) {
    readSnapshotSchemaVersion(join(paths.libraryDir, 'library.sqlite'));
    bindDirectory(paths.libraryDir, entry.sharedId);
    registry.legacyRoot = resolve(dataDir);
    saveLibraryRegistry(stateDir, registry);
  }
  return { dataDir, entry, paths, chosen };
}
