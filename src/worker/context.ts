/** Worker 运行时上下文、受限仓储端口及动作处理器类型定义。 */
import type { CardCatalog } from '../catalog';
import type { WorkerReplyMessage } from '../core/action-contracts';
import type { Anchor, Material } from '../core/model';
import { savedOcclusionCards, validateOcclusionUndo } from '../data/contracts';
import type { DomainRepository, Repository } from '../data/database';
import { writeDirectoryMove } from '../data/directory-moves';
import { queryGraphData } from '../data/graph';
import { saveImageOcclusion, undoImageOcclusion } from '../data/image-occlusion';
import { imagePreview } from '../data/image-preview';
import type { CardRelations } from '../data/relations';
import { listRequiredPrerequisitesForIds } from '../data/relations';
import {
  exportSelectedCardsToDirectory,
  importAnkiExport,
  importAnkiSource,
  importAsset,
  importMarkdownToSystem,
  mergeLibraryIntoRepository,
  removeExportedNodes,
} from '../data/transfer';
import type { DirectoryProjection } from '../folders/directory';
import { listOptimizationDecks, optimizeParameters, retentionReport } from '../study/analytics';
import type { StudyService } from '../study/study';
import {
  archiveScheduleConflict,
  applySyncDecisions,
  collectSyncDecisions,
  isObsoleteConflict,
  rememberScheduleConflict,
  resolveSyncConflict,
  storedScheduleConflicts,
  syncDecisionDispute,
  syncDecisionFor,
} from '../sync/conflicts';
import type { ContentAssets, ContentJournal } from '../sync/content-sync';
import {
  applySyncOps,
  collectMemoryGarbage,
  collectSyncOps,
  createEventIndexReader,
  maxSyncOpSeq,
  readSyncOpCursor,
  replayPendingSyncOps,
  syncOpIndexId,
  syncOpWindow,
  writeSyncOpCursor,
} from '../sync/op-reducers';

export interface WorkerRuntimeOps {
  readonly contentJournal: () => ContentJournal;
  readonly contentAssets: () => ContentAssets;
  readonly getEventIndex: () => ReturnType<typeof createEventIndexReader>;
  readonly scheduleFtsFlush: (delayMs?: number) => void;
  readonly notify: (reply: WorkerReplyMessage) => void;
  readonly close: () => void;
  readonly data: ReturnType<typeof createWorkerDataOps>;
  readonly analytics: ReturnType<typeof createWorkerAnalyticsOps>;
  readonly sync: ReturnType<typeof createWorkerSyncOps>;
}

function createWorkerDataOps(repository: Repository) {
  return {
    saveOcclusion: (input: Parameters<typeof saveImageOcclusion>[1], registerCard: (id: string) => void) =>
      saveImageOcclusion(repository, input, registerCard),
    savedOcclusionCards: (changes: Parameters<typeof savedOcclusionCards>[1]) =>
      savedOcclusionCards(repository, changes),
    validateOcclusionUndo: (undo: Parameters<typeof validateOcclusionUndo>[1]) =>
      validateOcclusionUndo(repository, undo),
    undoOcclusion: (undo: Parameters<typeof undoImageOcclusion>[1]) => undoImageOcclusion(repository, undo),
    queryGraphData: (input?: Parameters<typeof queryGraphData>[1]) => queryGraphData(repository, input),
    writeDirectoryMove: (action: Parameters<typeof writeDirectoryMove>[1], payload: unknown) =>
      writeDirectoryMove(repository, action, payload),
    listRequiredPrerequisitesForIds: (ids: string[]) => listRequiredPrerequisitesForIds(repository, ids),
    importAsset: (path: string) => importAsset(repository, path),
    imagePreview: (id: string, bound?: number) => imagePreview(repository, id, bound),
    importAnkiExport: (bundle: string, media: string, merge = true) =>
      importAnkiExport(repository, bundle, media, merge),
    importAnkiSource: (sourcePath: string) => importAnkiSource(repository, sourcePath),
    mergeLibrary: (sourceDir: string, name: string) => mergeLibraryIntoRepository(repository, sourceDir, name),
    exportCards: (ids: string[], targetDir: string) => exportSelectedCardsToDirectory(repository, ids, targetDir),
    removeExportedNodes: (cardIds: string[], folderIds: string[]) =>
      removeExportedNodes(repository, cardIds, folderIds),
    importMarkdownToSystem: (sourcePath: string) => importMarkdownToSystem(repository, sourcePath),
  };
}

function createWorkerAnalyticsOps(repository: Repository) {
  return {
    optimizeParameters: (input: Parameters<typeof optimizeParameters>[1]) => optimizeParameters(repository, input),
    listOptimizationDecks: () => listOptimizationDecks(repository),
    cardRetentionReport: (input: Parameters<typeof retentionReport>[1]) => retentionReport(repository, input),
  };
}

function createWorkerSyncOps(repository: Repository) {
  return {
    collectSyncOps: (ids: string[]) => collectSyncOps(repository, ids),
    syncOpIndexId: () => syncOpIndexId(repository),
    maxSyncOpSeq: () => maxSyncOpSeq(repository),
    syncOpWindow: (sinceSeq: number, limit: number, studyChanges: boolean) =>
      syncOpWindow(repository, sinceSeq, limit, studyChanges),
    readSyncOpCursor: (deviceId: string, indexId: string) => readSyncOpCursor(repository, deviceId, indexId),
    writeSyncOpCursor: (deviceId: string, indexId: string, seq: number) =>
      writeSyncOpCursor(repository, deviceId, indexId, seq),
    applySyncOps: (ops: Parameters<typeof applySyncOps>[1], opts?: Parameters<typeof applySyncOps>[2]) =>
      applySyncOps(repository, ops, opts),
    replayPendingSyncOps: () => replayPendingSyncOps(repository),
    collectMemoryGarbage: (now: number, olderThanMs?: number) => collectMemoryGarbage(repository, now, olderThanMs),
    storedScheduleConflicts: () => storedScheduleConflicts(repository),
    syncDecisionDispute: (detail: Parameters<typeof syncDecisionDispute>[1]) => syncDecisionDispute(repository, detail),
    rememberScheduleConflict: (detail: Parameters<typeof rememberScheduleConflict>[1], peer: string, file?: string) =>
      rememberScheduleConflict(repository, detail, peer, file),
    archiveScheduleConflict: (file: string, reason: string) => archiveScheduleConflict(repository, file, reason),
    isObsoleteConflict: (conflict: Parameters<typeof isObsoleteConflict>[1]) =>
      isObsoleteConflict(repository, conflict),
    syncDecisionFor: (conflict: Parameters<typeof syncDecisionFor>[1]) => syncDecisionFor(repository, conflict),
    applySyncDecisions: (values: unknown) => applySyncDecisions(repository, values),
    collectSyncDecisions: () => collectSyncDecisions(repository),
    resolveSyncConflict: (
      file: string,
      conflict: Parameters<typeof resolveSyncConflict>[2],
      choice: Parameters<typeof resolveSyncConflict>[3],
    ) => resolveSyncConflict(repository, file, conflict, choice),
  };
}

/** 构造 Worker 运行时操作端口，将完整 Repository 留在宿主装配层内。 */
export function createWorkerOps(
  repository: Repository,
  base: Omit<WorkerRuntimeOps, 'data' | 'analytics' | 'sync'>,
): WorkerRuntimeOps {
  return {
    ...base,
    data: createWorkerDataOps(repository),
    analytics: createWorkerAnalyticsOps(repository),
    sync: createWorkerSyncOps(repository),
  };
}

export interface WorkerRuntimeContext {
  readonly repository: DomainRepository;
  readonly study: StudyService;
  readonly catalog: CardCatalog;
  readonly directory: DirectoryProjection;
  readonly relations: CardRelations;
  readonly ops: WorkerRuntimeOps;
}

export type WorkerActionHandler = (
  ctx: WorkerRuntimeContext,
  payload: unknown,
  body: { [key: string]: unknown },
) => unknown | Promise<unknown>;

export function asStr(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export type { Anchor, Material };
