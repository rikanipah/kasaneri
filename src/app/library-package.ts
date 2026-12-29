import { extractAndroid } from './android-package';
import { archiveRoot, transferVersions } from './archive-store';
/** 资料库单文件包（.kn）打包、解包、导出与导入为独立新库。 */
import { type BigIntStats, existsSync, statSync } from 'node:fs';
import { cp, lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { t } from '../core/i18n';
import { importRetainedSnapshots } from './retained-snapshots';
import { packageLocations, transferBackupExtras } from './backup-extras';
import type { LibraryEntry, LibraryRegistry } from '../core/model';
import { omitPackageParameters, setNewLibraryParameters } from '../data/transfer';
import { prepareIndependentLibrary } from '../data/backup-state';
import { omitPackageEditChoices } from '../data/snapshot-io';
import {
  dedupeLibraryLabel,
  managedLibraryParent,
  prepareLibraryDirectory,
  readLibraryRegistry,
  saveEntry,
} from './libraries';
import { readDirectoryIdentity, requireLibraryName, validLibraryName } from './library-identity';
import { validateSnapshot, writeSnapshot } from './snapshot';
import { zipEntries } from './zip-directory';
import { packDirectoryToZipStream, unpackZipToDirectoryStream } from './zip-stream';

interface PackageManifest {
  format?: string;
  libraryName?: string;
  exportedAt?: string;
  extraFiles?: number;
  archiveHash?: string;
  retainedCount?: number;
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
  android?: boolean;
  archiveTime?: number;
  backupTime?: number;
  extraFiles?: number;
  archiveHash?: string;
  retainedCount?: number;
  cleanup: () => Promise<void>;
}

function snapshotTime(manifest: PackageManifest) {
  if (manifest.format === 'library-package') return undefined;
  if (
    manifest.format === 'library-backup' &&
    (!Number.isSafeInteger(manifest.retainedCount) || !Number.isSafeInteger(manifest.extraFiles))
  )
    throw Error(t('资料库完整性校验失败。'));
  const time = Date.parse(manifest.exportedAt ?? '');
  if (Number.isSafeInteger(time) && time > 0) return time;
  if (manifest.format === 'library-backup') throw Error(t('资料库完整性校验失败。'));
  return undefined;
}

async function isAndroidPackage(filePath: string): Promise<boolean> {
  const handle = await open(filePath, 'r');
  try {
    const first = Buffer.alloc(1);
    const { bytesRead } = await handle.read(first, 0, 1, 0);
    if (bytesRead > 0 && first[0] === 123) {
      throw Error(t('这是安卓工作目录文件。请在安卓资料库管理中导出含附件的备份，再导入。'));
    }
    const fileSize = BigInt((await handle.stat()).size);
    if (fileSize < 22n) return false;
    let hasManifest = false;
    let hasSnapshot = false;
    let hasReviews = false;
    let hasPcDb = false;
    for await (const { relName } of zipEntries(handle, fileSize)) {
      if (relName === 'manifest.json') hasManifest = true;
      else if (relName === 'snapshot.json') hasSnapshot = true;
      else if (relName === 'reviews.json') hasReviews = true;
      else if (relName === 'library/library.sqlite') hasPcDb = true;
    }
    return hasManifest && hasSnapshot && hasReviews && !hasPcDb;
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function extractLibraryPackage(
  sourcePath: string,
  _independent = false,
): Promise<ExtractedLibraryPackage> {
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
      extraFiles: manifest.extraFiles,
      archiveHash: manifest.archiveHash,
      retainedCount: manifest.retainedCount,
      backupTime: snapshotTime(manifest),
      libraryDir: libDir,
      libraryName,
      cleanup: async () => {},
    };
  }
  const stage = await mkdtemp(join(tmpdir(), 'kn-lib-import-'));
  try {
    if (await isAndroidPackage(full)) {
      const imported = await extractAndroid(full, stage);
      return {
        rootDir: stage,
        libraryDir: join(stage, 'library'),
        ...imported,
        android: true,
        cleanup: async () => {
          await rm(stage, { recursive: true, force: true }).catch(() => {});
        },
      };
    }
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
      extraFiles: manifest.extraFiles,
      archiveHash: manifest.archiveHash,
      retainedCount: manifest.retainedCount,
      backupTime: snapshotTime(manifest),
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
  const extracted = await extractLibraryPackage(sourcePath, true);
  try {
    return await importExtractedLibrary(stateDir, dataDir, extracted, customName, adoptParameters);
  } finally {
    await extracted.cleanup();
  }
}

async function safeCopy(from: string, to: string) {
  if (!existsSync(from)) return;
  await cp(from, to, {
    recursive: true,
    filter: async path => {
      const stat = await lstat(path);
      if (!stat.isFile() && !stat.isDirectory()) throw Error(t('附件路径无效。'));
      return true;
    },
  });
}

/** 只有完整复制并隔离身份后才登记新库。来源目录和已登记库不参与清理。 */
export async function importExtractedLibrary(
  stateDir: string,
  dataDir: string,
  extracted: ExtractedLibraryPackage,
  customName?: string,
  adoptParameters?: boolean,
) {
  const base = validLibraryName(extracted.libraryName) ? extracted.libraryName : 'Imported';
  const existing = readLibraryRegistry(stateDir);
  const parent = managedLibraryParent(dataDir, existing);
  const desired = customName === undefined ? base : requireLibraryName(customName);
  const targetName = dedupeLibraryLabel(existing, desired, undefined, parent, true);
  const { created } = prepareLibraryDirectory(stateDir, dataDir, targetName);
  const root = created.path!;
  const library = join(root, 'library');
  try {
    for (const name of ['library.sqlite', 'history.sqlite', 'assets', 'cache']) {
      await safeCopy(join(extracted.libraryDir, name), join(library, name));
    }
    const database = join(library, 'library.sqlite');
    if (extracted.backupTime === undefined && adoptParameters !== undefined) {
      setNewLibraryParameters(database, adoptParameters);
    }
    await importRetainedSnapshots(extracted, root);
    if (extracted.archiveHash !== undefined) {
      // 安卓单文件历史已在入库时续计，存档单独计算跨端存放时长。
      const archiveTime = extracted.archiveTime ?? extracted.backupTime;
      if (!archiveTime) throw Error(t('资料库完整性校验失败。'));
      await transferVersions(
        join(extracted.rootDir, 'archives'),
        archiveRoot(library),
        Math.max(0, Date.now() - archiveTime),
        extracted.archiveHash,
      );
    }
    if (extracted.extraFiles !== undefined) {
      const restored = await transferBackupExtras(packageLocations(extracted.rootDir), packageLocations(root));
      if (restored !== extracted.extraFiles) throw Error(t('资料库完整性校验失败。'));
    }
    prepareIndependentLibrary(database, extracted.backupTime);
    if (extracted.android && !customName) created.displayName = dedupeLibraryLabel(existing, extracted.libraryName);
    created.syncEnabled = false;
    const { registry } = saveEntry(stateDir, readLibraryRegistry(stateDir), created);
    return { registry, created };
  } catch (error) {
    if (
      readDirectoryIdentity(root) === created.sharedId &&
      !readLibraryRegistry(stateDir).libraries.some(e => e.id === created.id)
    ) {
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}
