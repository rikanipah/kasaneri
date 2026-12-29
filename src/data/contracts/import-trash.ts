/** 回收站、附件回收站及 Anki/Markdown 导入导出契约校验。 */
import type { Asset } from '../../core/model';
import { TRASH_RETENTION_RANGE } from '../../core/settings';
import type { Repository } from '../database';
import type { AnkiImportReport } from '../transfer';
import { flag, id, invalid, record } from './primitives';

export interface TrashActions {
  removeSelection: { input: { ids: string[]; roots: string[] }; output: string[] };
  remove: {
    input: { id: string; mode?: Parameters<Repository['remove']>[1] };
    output: ReturnType<Repository['remove']>;
  };
  clearFolder: { input: { id: string }; output: ReturnType<Repository['clearFolder']> };
  undoCreation: { input: { id: string }; output: ReturnType<Repository['undoCreation']> };
  trashRestore: { input: { id: string; batchStamp?: number }; output: ReturnType<Repository['trashRestore']> };
  trashPurge: { input: { id: string }; output: true };
  trashCleanup: { input: { retentionDays?: number } | undefined; output: ReturnType<Repository['trashCleanup']> };
}

export type TrashRequest = <K extends keyof TrashActions>(
  action: K,
  ...args: undefined extends TrashActions[K]['input']
    ? [payload?: TrashActions[K]['input']]
    : [payload: TrashActions[K]['input']]
) => Promise<TrashActions[K]['output']>;

export function readFileSnapshotLimit(input: unknown): number | undefined {
  if (input === undefined) return undefined;
  const value = record(input);
  if (Object.keys(value).some(key => key !== 'limit')) invalid();
  const { limit } = value;
  if (limit === undefined) return undefined;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) invalid();
  return limit;
}

export function readFileSnapshotRestore(input: unknown) {
  const value = record(input);
  if (Object.keys(value).some(key => !['id', 'nodeId', 'revision'].includes(key))) invalid();
  const { revision } = value;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) invalid();
  return { id: id(value.id), nodeId: id(value.nodeId), revision };
}

export function readTrashId(input: unknown): string {
  return id(record(input).id);
}

export function readTrashRestore(input: unknown): TrashActions['trashRestore']['input'] {
  const value = record(input),
    { batchStamp } = value;
  if (
    batchStamp !== undefined &&
    (typeof batchStamp !== 'number' || !Number.isSafeInteger(batchStamp) || batchStamp < 0)
  )
    invalid();
  return batchStamp === undefined ? { id: id(value.id) } : { id: id(value.id), batchStamp };
}

export function readRemovalSelection(input: unknown) {
  const { ids, roots } = record(input);
  if (!Array.isArray(ids) || !ids.length || !Array.isArray(roots) || !roots.length) invalid();
  const selected = ids.map(value => id(value));
  const confirmed = roots.map(value => id(value));
  if (new Set(selected).size !== selected.length || new Set(confirmed).size !== confirmed.length) invalid();
  return { selected, confirmed };
}

export function readRemoval(input: unknown): TrashActions['remove']['input'] {
  const value = record(input),
    { mode } = value;
  if (
    Object.keys(value).some(k => k !== 'id' && k !== 'mode') ||
    (mode !== undefined && mode !== 'single' && mode !== 'branch')
  )
    invalid();
  return { id: id(value.id), mode };
}

export function readRetentionDays(input: unknown): number | undefined {
  if (input === undefined) return undefined;
  const value = record(input);
  if (Object.keys(value).some(k => k !== 'retentionDays')) invalid();
  const { retentionDays } = value;
  const [min, max] = TRASH_RETENTION_RANGE;
  if (
    retentionDays !== undefined &&
    (typeof retentionDays !== 'number' ||
      !Number.isInteger(retentionDays) ||
      retentionDays < min ||
      retentionDays > max)
  )
    invalid();
  return retentionDays;
}

interface AssetTrashActions {
  assetUsage: { input: { limit?: number } | undefined; output: ReturnType<Repository['assetUsage']> & { dir: string } };
  assetTrashList: { input: undefined; output: ReturnType<Repository['trashedAssets']> };
  assetTrashUnused: { input: undefined; output: ReturnType<Repository['trashUnusedAssets']> };
  assetRestore: { input: { id: string }; output: boolean };
  assetPurge: { input: { id: string }; output: boolean };
}

export type AssetTrashRequest = <K extends keyof AssetTrashActions>(
  action: K,
  ...args: undefined extends AssetTrashActions[K]['input']
    ? [payload?: AssetTrashActions[K]['input']]
    : [payload: AssetTrashActions[K]['input']]
) => Promise<AssetTrashActions[K]['output']>;

export function validateAssetTrashEmpty(value: unknown): void {
  if (value !== undefined) invalid();
}

export function readAssetTrashLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const { limit } = record(value);
  if (limit === undefined) return undefined;
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000) invalid();
  return limit;
}

export function readAssetTrashId(value: unknown): string {
  return id(record(value).id);
}

export interface ImportAssetInput {
  path: string;
}

export interface MergeLibraryInput {
  batch?: boolean;
  sourceLibraryDir: string;
  libraryName?: string;
  adoptParameters?: boolean;
}

export function readMergeLibrary(input: unknown): MergeLibraryInput {
  const value = record(input);
  if (value.libraryName !== undefined && typeof value.libraryName !== 'string') invalid();
  return {
    sourceLibraryDir: filePath(value.sourceLibraryDir),
    libraryName: value.libraryName,
    batch: flag(value.batch),
    adoptParameters: flag(value.adoptParameters),
  };
}

export interface ImportAnkiExportInput {
  bundle: string;
  media: string;
  adoptParameters?: boolean;
}

export interface ImportActions {
  importAsset: { input: ImportAssetInput; output: Asset };
  importAnkiExport: { input: ImportAnkiExportInput; output: AnkiImportReport };
}

function filePath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || value.includes('\0')) invalid();
  return value;
}

export function readImportAsset(input: unknown): ImportAssetInput {
  return { path: filePath(record(input).path) };
}

export function readImportAnkiExport(input: unknown): ImportAnkiExportInput {
  const value = record(input);
  return { bundle: filePath(value.bundle), media: filePath(value.media), adoptParameters: flag(value.adoptParameters) };
}

export function readImportAnkiSource(input: unknown) {
  const value = record(input);
  return { sourcePath: filePath(value.sourcePath).trim(), adoptParameters: flag(value.adoptParameters) };
}

export function readImportSourcePath(input: unknown): { sourcePath: string } {
  const value = record(input);
  if (typeof value.sourcePath !== 'string' || !value.sourcePath.trim()) invalid();
  return { sourcePath: value.sourcePath.trim() };
}
