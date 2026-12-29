/** 移动已关闭的命名库。中断后仅在单一目录身份可验证时补齐登记。 */
import { existsSync, lstatSync, statSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { verifiedCopy } from './library-copy';
import { basename, isAbsolute, join } from 'node:path';
import { t } from '../core/i18n';
import type { LibraryEntry } from '../core/model';
import { assertAvailable, checkedLibraryPaths, readLibraryRegistry, saveEntry } from './libraries';
import { assertOutsideLibraries, assertSeparateDirectories, readDirectoryIdentity } from './library-identity';

const journal = (stateDir: string) => join(stateDir, 'library-move.json');
function invalid(): never {
  throw Error(t('资料库身份不一致，请检查原目录和副本。'));
}

function validateTarget(stateDir: string, dataDir: string, entry: LibraryEntry, target: string) {
  if (!isAbsolute(target) || basename(target) !== entry.name) invalid();
  assertSeparateDirectories(target, stateDir);
  assertSeparateDirectories(target, entry.path!);
  const registry = readLibraryRegistry(stateDir);
  assertOutsideLibraries(target, registry.legacyRoot);
  assertAvailable(dataDir, registry, target, entry.id);
}

export function recoverLibraryMove(stateDir: string, dataDir: string) {
  const file = journal(stateDir);
  if (!existsSync(file)) return;
  const { id, sharedId, source, target, cross } = JSON.parse(readFileSync(file, 'utf8'));
  const registry = readLibraryRegistry(stateDir);
  const entry = registry.libraries.find(item => item.id === id);
  if (
    !entry ||
    entry.layout !== 'named' ||
    entry.sharedId !== sharedId ||
    id === 'default' ||
    !isAbsolute(source) ||
    !isAbsolute(target) ||
    ![source, target].includes(entry.path)
  )
    invalid();
  const moved = existsSync(target);
  if (cross === true && existsSync(source) && entry.path === source && readDirectoryIdentity(source) === sharedId) {
    // 原库还在原位，目标未提交。保留两份文件，由用户核对。
    unlinkSync(file);
    return;
  }
  if (moved === existsSync(source)) invalid();
  const path = moved ? target : source;
  if (lstatSync(path).isSymbolicLink() || readDirectoryIdentity(path) !== sharedId) invalid();
  if (entry.path !== path) {
    if (!moved) invalid();
    validateTarget(stateDir, dataDir, entry, path);
    saveEntry(stateDir, registry, { ...entry, path, managed: false });
  }
  unlinkSync(file);
}

function prepareMove(stateDir: string, dataDir: string, expected: LibraryEntry, parent: string, allowActive = false) {
  recoverLibraryMove(stateDir, dataDir);
  const registry = readLibraryRegistry(stateDir);
  const entry = registry.libraries.find(item => item.id === expected.id);
  if (
    !entry?.path ||
    entry.layout !== 'named' ||
    entry.id === 'default' ||
    (!allowActive && entry.id === registry.activeId) ||
    entry.sharedId !== expected.sharedId ||
    entry.path !== expected.path
  )
    invalid();
  checkedLibraryPaths(dataDir, registry, entry.id);
  const source = entry.path;
  const target = join(parent, entry.name);
  if (lstatSync(source).isSymbolicLink() || lstatSync(join(source, 'library')).isSymbolicLink()) invalid();
  if (existsSync(target)) throw Error(t('资料库名称或目录已存在。'));
  validateTarget(stateDir, dataDir, entry, target);
  return { source, target, entry, registry };
}

export async function relocateLibrary(
  stateDir: string,
  dataDir: string,
  expected: LibraryEntry,
  parent: string,
  allowActive = false,
) {
  const plan = prepareMove(stateDir, dataDir, expected, parent, allowActive);
  if (lstatSync(plan.source, { bigint: true }).dev === statSync(parent, { bigint: true }).dev) {
    try {
      moveLibrary(stateDir, dataDir, expected, parent, allowActive);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    }
  }
  return moveAcrossVolumes(stateDir, dataDir, expected, parent, allowActive);
}

export async function moveAcrossVolumes(
  stateDir: string,
  dataDir: string,
  expected: LibraryEntry,
  parent: string,
  allowActive = false,
) {
  const { source, target } = prepareMove(stateDir, dataDir, expected, parent, allowActive);
  const stage = await verifiedCopy(source, parent);
  const { registry, entry } = prepareMove(stateDir, dataDir, expected, parent, allowActive);
  if (readDirectoryIdentity(stage) !== entry.sharedId) invalid();
  const retained = source + '.kasaneri-recovery-' + randomUUID();
  const file = journal(stateDir);
  writeFileSync(file, JSON.stringify({ source, target, id: entry.id, sharedId: entry.sharedId, cross: true }), {
    flag: 'wx',
    flush: true,
  });
  let published = false;
  let parked = false;
  try {
    renameSync(stage, target);
    published = true;
    renameSync(source, retained);
    parked = true;
    saveEntry(stateDir, registry, { ...entry, path: target, managed: false });
  } catch (error) {
    if (parked && !existsSync(source)) renameSync(retained, source);
    if (published && existsSync(source)) renameSync(target, stage);
    unlinkSync(file);
    throw error;
  }
  unlinkSync(file);
  return retained;
}

export function moveLibrary(
  stateDir: string,
  dataDir: string,
  expected: LibraryEntry,
  parent: string,
  allowActive = false,
) {
  const { source, target, entry, registry } = prepareMove(stateDir, dataDir, expected, parent, allowActive);
  const file = journal(stateDir);
  writeFileSync(file, JSON.stringify({ id: entry.id, sharedId: entry.sharedId, source, target }), {
    flag: 'wx',
    flush: true,
  });
  try {
    renameSync(source, target);
  } catch (error) {
    unlinkSync(file);
    if ((error as NodeJS.ErrnoException).code === 'EXDEV')
      throw Object.assign(Error(t('仅支持同盘移动，原目录已保留。')), { code: 'EXDEV' });
    throw error;
  }
  try {
    if (readDirectoryIdentity(target) !== entry.sharedId) invalid();
    saveEntry(stateDir, registry, { ...entry, path: target, managed: false });
  } catch (error) {
    if (!existsSync(source) && readDirectoryIdentity(target) === entry.sharedId) {
      renameSync(target, source);
      unlinkSync(file);
    }
    throw error;
  }
  unlinkSync(file);
}
