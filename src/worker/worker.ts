/** 装配资料库服务，接收主进程动作并分发至领域处理器。 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { CardCatalog } from '../catalog';
import { workerErrorCounts, type WorkerReplyMessage } from '../core/action-contracts';
import { DEFAULT_LOCALE, parseLocale, setLocale, t } from '../core/i18n';
import type { UnknownObject } from '../data/contracts';
import { writeDirectoryMove } from '../data/directory-moves';
import { libraryInventory } from '../data/library-inventory';
import { Repository } from '../data/database';
import { CardRelations } from '../data/relations';
import { importVault, writeStudyFiles } from '../data/transfer';
import { DirectoryProjection } from '../folders/directory';
import { runOptimizationBatch } from '../study/optimization-batch';
import { StudyService } from '../study/study';
import { ContentAssets, ContentJournal } from '../sync/content-sync';
import { createEventIndexReader } from '../sync/op-reducers';
import { bindRepositoryOperations } from './repository-operations';
import { WORKER_ACTION_HANDLERS, isWorkerAction, type WorkerRuntimeContext } from './handlers';
import { isLowPriorityAction, WorkerTaskQueue } from './worker-queue';

const port = parentPort!;
setLocale(parseLocale(workerData.locale) ?? DEFAULT_LOCALE);

let repository: Repository;
let study: StudyService;
let catalog: CardCatalog;
let directory: DirectoryProjection;
let relations: CardRelations;
let eventIndex: ReturnType<typeof createEventIndexReader> | null = null;
let journal: ContentJournal | undefined;
let assets: ContentAssets | undefined;
let closed = false;

const FTS_IDLE_BATCH = 2000;
let ftsFlushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleFtsFlush(delayMs = 2500): void {
  if (closed) return;
  if (ftsFlushTimer) clearTimeout(ftsFlushTimer);
  ftsFlushTimer = setTimeout(() => {
    ftsFlushTimer = null;
    if (!closed && repository) {
      try {
        const flushed = repository.flushFtsDirty(FTS_IDLE_BATCH);
        if (flushed >= FTS_IDLE_BATCH) scheduleFtsFlush(50);
      } catch (error) {
        console.error('[fts-flush]', error);
      }
    }
  }, delayMs);
  ftsFlushTimer.unref?.();
}

function contentJournal(): ContentJournal {
  if (workerData.contentSync !== true) throw Error(t('卡片内容同步未启用。'));
  return (journal ??= new ContentJournal(repository));
}

function contentAssets(): ContentAssets {
  if (workerData.contentSync !== true) throw Error(t('卡片内容同步未启用。'));
  return (assets ??= new ContentAssets(repository));
}

function closeWorker(): void {
  if (closed) return;
  closed = true;
  if (ftsFlushTimer) {
    clearTimeout(ftsFlushTimer);
    ftsFlushTimer = null;
  }
  eventIndex = null;
  assets?.close();
  repository.close();
}

let runtimeContext: WorkerRuntimeContext | null = null;
function getContext(): WorkerRuntimeContext {
  return (runtimeContext ??= {
    repository,
    study,
    catalog,
    directory,
    relations,
    ops: {
      ...bindRepositoryOperations(repository),
      runOptimizationBatch: (input, draft, control) => runOptimizationBatch(study, input, draft, control),
      contentJournal,
      contentAssets,
      getEventIndex: () => (eventIndex ??= createEventIndexReader(repository)),
      scheduleFtsFlush,
      writeDirectoryMove: (action, payload) => writeDirectoryMove(repository, action, payload),
      close: closeWorker,
    },
  });
}

const ready = (async () => {
  const libraryDir = workerData.libraryDir || workerData.dataDir;
  if (workerData.studyExport) return port.postMessage(writeStudyFiles(libraryDir, workerData.studyExport));
  if (workerData.inventoryOnly) return port.postMessage(libraryInventory(libraryDir));
  repository = new Repository(libraryDir, String(workerData.trashDir || join(libraryDir, '..', 'trash')));
  if (workerData.expectedSchema && repository.info().schemaVersion !== workerData.expectedSchema) {
    repository.close();
    throw Error(t('资料库完整性校验失败。'));
  }
  repository.ensureDefaultFolder();
  if (!repository.getSetting('importComplete') && workerData.sourceVault && existsSync(workerData.sourceVault))
    importVault(repository, workerData.sourceVault);
  study = await StudyService.create(repository);
  catalog = new CardCatalog(repository);
  directory = new DirectoryProjection(repository);
  eventIndex = null;
  relations = new CardRelations(repository);
  if (repository.nodes.hasUnindexedFts()) scheduleFtsFlush(200);
  port.postMessage({ ready: true, info: repository.info() });
})();
void ready.catch(error => port.postMessage({ fatal: error instanceof Error ? error.message : String(error) }));

const requiredRequestPayload = new Set([
  'directoryPath',
  'get',
  'path',
  'anchors',
  'cardRelations',
  'memoryTree',
  'searchRelatedCards',
  'searchPrerequisites',
  'memoryEdges',
  'search',
  'cardTags',
  'leechCount',
  'laterCount',
  'asset',
  'preview',
]);

function asRecord(value: unknown): UnknownObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownObject) : {};
}

function readWorkerMessage(message: unknown): { id: number | undefined; action: string; payload: unknown } {
  const raw = asRecord(message);
  return {
    id: typeof raw.id === 'number' ? raw.id : undefined,
    action: typeof raw.action === 'string' ? raw.action : '',
    payload: raw.payload,
  };
}

const taskQueue = new WorkerTaskQueue<unknown>(
  message => handleMessage(message),
  message => isLowPriorityAction(readWorkerMessage(message).action),
);
port.on('message', (message: unknown) => taskQueue.enqueue(message));

async function handleMessage(message: unknown) {
  const { id, action, payload } = readWorkerMessage(message);
  const body = asRecord(payload);
  try {
    await ready;
    if (closed && action !== 'close') throw Error(t('资料库已关闭。'));
    if (requiredRequestPayload.has(action) && (!payload || typeof payload !== 'object' || Array.isArray(payload)))
      throw Error(t('无效请求。'));
    if (!isWorkerAction(action)) throw Error(t('无效的数据操作。'));
    const handler = WORKER_ACTION_HANDLERS[action];
    const result = await handler(getContext(), payload, body);
    port.postMessage({ id, result } satisfies WorkerReplyMessage);
  } catch (error) {
    port.postMessage({
      id,
      error: error instanceof Error ? t(error.message) : String(error),
      ...workerErrorCounts(error),
    } satisfies WorkerReplyMessage);
  }
}
