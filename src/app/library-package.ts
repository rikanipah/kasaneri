/** 资料库单文件包（.kasaneri）打包、解包、导出与导入为独立新库。 */
import { type BigIntStats, existsSync, mkdirSync, statSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { t } from '../core/i18n';
import type { LibraryEntry, LibraryRegistry } from '../core/model';
import { omitPackageParameters, setNewLibraryParameters } from '../data/transfer';
import { omitPackageEditChoices, rotatePackageSyncOpIndex } from '../data/snapshot-io';
import { createLibraryEntry, managedLibraryParent, readLibraryRegistry, resolveLibraryPaths } from './libraries';
import { validLibraryName } from './library-identity';
import { validateSnapshot, writeSnapshot } from './snapshot';
import { packDirectoryToZipStream, unpackZipToDirectoryStream } from './zip-stream';

interface PackageManifest {
  format?: string;
  libraryName?: string;
}

/** 将目录流式打包为标准 ZIP/ZIP64 文件（小文件/SQLite 使用 Deflate，已压缩媒体使用 Store）。 */
export async function packDirectoryToZip(
  sourceDir: string,
  targetFile: string,
  options?: { forceZip64?: boolean; beforePublish?: (file: BigIntStats) => Promise<void> },
): Promise<void> {
  await packDirectoryToZipStream(sourceDir, targetFile, options);
}

/** 将标准 ZIP/ZIP64 文件流式解压到目标目录（防止路径穿越）。 */
export async function unpackZipToDirectory(zipFile: string, targetDir: string): Promise<void> {
  await unpackZipToDirectoryStream(zipFile, targetDir);
}

export async function exportLibraryPackage(
  libraryDir: string,
  libraryName: string,
  destinationFile: string,
  beforePublish?: (file: BigIntStats) => Promise<void>,
  includeParameters = true,
): Promise<string> {
  const stage = await mkdtemp(join(tmpdir(), 'kn-lib-export-'));
  try {
    const snapDir = await writeSnapshot(libraryDir, stage, database => {
      omitPackageEditChoices(database);
      if (!includeParameters) omitPackageParameters(database);
    });
    const manifestPath = join(snapDir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as PackageManifest;
    manifest.format = 'library-package';
    manifest.libraryName = libraryName;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    await packDirectoryToZip(snapDir, destinationFile, beforePublish ? { beforePublish } : undefined);
    return resolve(destinationFile);
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

export interface ExtractedLibraryPackage {
  rootDir: string;
  libraryDir: string;
  libraryName: string;
  cleanup: () => Promise<void>;
}

export async function extractLibraryPackage(sourcePath: string): Promise<ExtractedLibraryPackage> {
  const full = resolve(sourcePath);
  if (!existsSync(full)) throw Error(t('找不到指定的资料库文件。'));
  const stat = statSync(full);
  if (stat.isDirectory()) {
    const libDir = await validateSnapshot(full);
    const manifest = JSON.parse(await readFile(join(full, 'manifest.json'), 'utf8')) as PackageManifest;
    const libraryName =
      typeof manifest.libraryName === 'string' && manifest.libraryName.trim()
        ? manifest.libraryName.trim()
        : basename(full);
    return {
      rootDir: full,
      libraryDir: libDir,
      libraryName,
      cleanup: async () => {},
    };
  }
  const stage = await mkdtemp(join(tmpdir(), 'kn-lib-import-'));
  try {
    await unpackZipToDirectory(full, stage);
    const libDir = await validateSnapshot(stage);
    const manifest = JSON.parse(await readFile(join(stage, 'manifest.json'), 'utf8')) as PackageManifest;
    const fallbackName = basename(full, extname(full)) || t('导入资料库');
    const libraryName =
      typeof manifest.libraryName === 'string' && manifest.libraryName.trim()
        ? manifest.libraryName.trim()
        : fallbackName;
    return {
      rootDir: stage,
      libraryDir: libDir,
      libraryName,
      cleanup: async () => {
        await rm(stage, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function importLibraryAsNew(
  stateDir: string,
  dataDir: string,
  sourcePath: string,
  customName?: string,
  adoptParameters?: boolean,
): Promise<{ registry: LibraryRegistry; created: LibraryEntry }> {
  const extracted = await extractLibraryPackage(sourcePath);
  let stage: string | undefined;
  try {
    let database = join(extracted.libraryDir, 'library.sqlite');
    if (adoptParameters !== undefined || extracted.rootDir === resolve(sourcePath)) {
      // 目录快照属于用户；所有清理和参数验证只在独立副本或临时解包目录中执行。
      stage = await mkdtemp(join(tmpdir(), 'kn-lib-settings-'));
      const copy = join(stage, 'library.sqlite');
      await cp(database, copy);
      if (adoptParameters !== undefined) setNewLibraryParameters(copy, adoptParameters);
      database = copy;
    }
    omitPackageEditChoices(database);
    const base = validLibraryName(extracted.libraryName) ? extracted.libraryName : 'Imported';
    const existing = readLibraryRegistry(stateDir);
    const parent = managedLibraryParent(dataDir, existing);
    const names = new Set(existing.libraries.map(entry => entry.name.toLowerCase()));
    let targetName = customName ?? base;
    if (!customName) {
      for (let i = 2; names.has(targetName.toLowerCase()) || existsSync(join(parent, targetName)); i++) {
        const suffix = '-' + i;
        targetName = base.slice(0, 64 - suffix.length) + suffix;
      }
    }
    const { registry, created } = createLibraryEntry(stateDir, dataDir, targetName);
    const { libraryDir } = resolveLibraryPaths(dataDir, created);
    mkdirSync(libraryDir, { recursive: true });
    await cp(database, join(libraryDir, 'library.sqlite'));
    const histSrc = join(extracted.libraryDir, 'history.sqlite');
    if (existsSync(histSrc)) {
      await cp(histSrc, join(libraryDir, 'history.sqlite'));
    }
    const assetsSrc = join(extracted.libraryDir, 'assets');
    if (existsSync(assetsSrc)) {
      await cp(assetsSrc, join(libraryDir, 'assets'), { recursive: true });
    }
    // 为导入的新库轮换同步操作流标识，避免与来源库共享同一序号空间
    rotatePackageSyncOpIndex(join(libraryDir, 'library.sqlite'));
    return { registry, created };
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {});
    await extracted.cleanup();
  }
}
