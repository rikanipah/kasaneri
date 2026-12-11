import { storedScheduleConflicts, rememberScheduleConflict, archiveScheduleConflict } from '../sync/conflict-store';
/** 装配资料库服务，接收主进程动作并返回结果。 */
import { parentPort, workerData } from 'node:worker_threads';
import { DEFAULT_LOCALE, parseLocale, setLocale, t } from '../core/i18n';
import { splitTags } from '../core/tags';
import { isReviewDeckId } from '../core/model';
import type { WorkerReplyMessage } from '../core/action-contracts';
import { join } from 'node:path';
import { Repository } from '../data/database';
import { StudyService } from '../study/study';
import { CardCatalog } from '../catalog';
import { buildWhere } from '../catalog/where';
import { dayStartMs } from '../core/study-day';
import { documentStamp } from '../content/anchors';
import { CardRelations } from '../data/card-relations';
import { DirectoryProjection } from '../folders/directory';
import { importAsset, importVault } from '../data/import-vault';
import { seedDefaultLibrary } from '../data/seed-library';
import { existsSync } from 'node:fs';
import { imagePreview } from '../data/image-preview';
import { saveImageOcclusion, undoImageOcclusion } from '../data/image-occlusion';
import { parseAssetEmbed } from '../core/image-occlusion';
import { listOptimizationDecks, optimizeParameters, retentionReport } from '../study/optimizer';
import { importAnkiExport } from '../data/import-anki';
import { importAnkiSource } from '../data/import-anki-package';
import { importMarkdownToSystem } from '../data/import-markdown-system';
import { exportSelectedCardsToDirectory, removeExportedNodes } from '../data/export-cards';
import { mergeLibraryIntoRepository } from '../data/merge-library';
import { applySyncOps, createEventIndexReader, collectSyncOps, replayPendingSyncOps } from '../sync/engine';
import { maxSyncOpSeq, readSyncOpCursor, syncOpIndexId, syncOpWindow, writeSyncOpCursor } from '../sync/op-stream';
import { ContentJournal } from '../sync/content-journal';
import { ContentAssets } from '../sync/content-assets';
import { collectMemoryGarbage } from '../sync/memory-ops';
import { writeDirectoryMove } from '../data/directory-moves';
import { queryGraphData } from '../data/graph';
import {
  applySyncDecisions,
  collectSyncDecisions,
  conflictResolutionKey,
  isConflictFile,
  isObsoleteConflict,
  resolveSyncConflict,
  syncDecisionFor,
  syncDecisionDispute,
} from '../sync/resolve-conflict';
import type { StudyActions } from '../study/contracts';
import {
  highlightMovePublication,
  invalidStudyRequest,
  readAnchorSet,
  readAssetTrashId,
  readAssetTrashLimit,
  readCreateMemoryChild,
  readCreateRequest,
  readDirectedHighlight,
  readHighlightConversion,
  readHighlightMemoryRelation,
  readHighlightMove,
  readHighlightMoveUndo,
  readHighlightRemoval,
  readImportAnkiExport,
  readImportAsset,
  readImportSourcePath,
  readKindChange,
  readOcclusionInput,
  readOcclusionUndo,
  readRelatedCard,
  readRemoval,
  readRenameRequest,
  readRetentionDays,
  readSaveInput,
  readSettingRead,
  readSettingWrite,
  readSyncArchiveConflict,
  readSyncContentCursor,
  readSyncRememberConflict,
  readSyncResolveConflict,
  readSyncSettingsResolve,
  readSyncSettingsSave,
  readTrashId,
  relationId,
  relationKey,
  savedOcclusionCards,
  signedHighlightMove,
  studyRecord,
  validateAssetTrashEmpty,
  validateOcclusionUndo,
  validateStudyChange,
  validateStudySubmission,
  validPrerequisiteMode,
  validStudyId,
  zoneId,
  zoneKind,
  type ImageOcclusionPublication,
} from '../data/contracts';
import {
  handleAddMemoryChild,
  handleAddMemoryPrerequisites,
  handleMemoryTree,
  handleRelateMemoryCards,
  handleRemoveCurrentCardRelations,
  handleRestoreCardRelations,
  handleRestoreMemoryEdges,
} from './worker-relations';
import {
  handleOptimizeDeckApply,
  handleReviewFocus,
  handleReviewGrade,
  handleReviewRefresh,
  handleReviewStart,
  handleReviewStop,
  handleReviewUndo,
  handleUndoPauseCard,
  handleZoneAction,
} from './worker-study';
import {
  handleSyncChooseContent,
  handleSyncContentApply,
  handleSyncContentList,
  handleSyncDiscardContent,
  handleSyncPendingCounts,
  handleSyncResolveStructure,
} from './worker-sync';
import { isLowPriorityAction, WorkerTaskQueue } from './worker-queue';
const port = parentPort!;
setLocale(parseLocale(workerData.locale) ?? DEFAULT_LOCALE);
let repository: Repository,
  study: StudyService,
  catalog: CardCatalog,
  directory: DirectoryProjection,
  relations: CardRelations;
let eventIndex: ReturnType<typeof createEventIndexReader> | null = null;
const getEventIndex = () => (eventIndex ??= createEventIndexReader(repository));
let journal: ContentJournal | undefined;
let assets: ContentAssets | undefined;
const relationDeps = () => ({ repository, relations, study });
const syncDeps = () => ({ repository, directory, study, contentJournal });
function contentJournal(): ContentJournal {
  if (workerData.contentSync !== true) throw Error(t('卡片内容同步未启用。'));
  return (journal ??= new ContentJournal(repository));
}
function contentAssets(): ContentAssets {
  if (workerData.contentSync !== true) throw Error(t('卡片内容同步未启用。'));
  return (assets ??= new ContentAssets(repository));
}
const ready = (async () => {
  const libraryDir = workerData.libraryDir || workerData.dataDir;
  repository = new Repository(libraryDir, String(workerData.trashDir || join(libraryDir, '..', 'trash')));

  repository.ensureDefaultFolder();
  if (!repository.getSetting('importComplete') && workerData.sourceVault && existsSync(workerData.sourceVault))
    importVault(repository, workerData.sourceVault);
  study = await StudyService.create(repository);
  catalog = new CardCatalog(repository);
  directory = new DirectoryProjection(repository);
  eventIndex = null;

  seedDefaultLibrary(repository, id => study.register(id));
  relations = new CardRelations(repository);
  if (repository.query('SELECT 1 FROM fts_unindexed LIMIT 1').get()) scheduleFtsFlush(200);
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
  'asset',
  'preview',
]);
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
function postReply(reply: WorkerReplyMessage): void {
  port.postMessage(reply);
}
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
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
port.on('message', (message: unknown) => {
  taskQueue.enqueue(message);
});

async function handleMessage(message: unknown) {
  const { id, action, payload } = readWorkerMessage(message);
  const body = asRecord(payload);
  try {
    await ready;
    if (closed && action !== 'close') throw Error(t('资料库已关闭。'));
    let result: unknown;
    if (requiredRequestPayload.has(action) && (!payload || typeof payload !== 'object' || Array.isArray(payload)))
      throw Error(t('无效请求。'));
    switch (action) {
      case 'info':
        result = repository.info();
        break;
      case 'children':
        result = directory.children(body as Parameters<DirectoryProjection['children']>[0]);
        break;
      case 'directoryBranches':
        result = directory.branches(
          body.types as Parameters<DirectoryProjection['branches']>[0],
          body.maxNodes as number | undefined,
        );
        break;
      case 'directoryPath':
        result = directory.path(str(body.id), body.types as Parameters<DirectoryProjection['path']>[1]);
        break;
      case 'zoneContainers':
        result = repository.zones.listContainers(zoneKind(body.zone));
        break;
      case 'zoneChildren':
      case 'zoneCreateContainer':
      case 'zoneRenameContainer':
      case 'zoneMoveContainer':
      case 'zoneRemoveContainer':
      case 'zoneRestoreContainer':
      case 'zoneMoveCards':
        result = await handleZoneAction(repository, study, action, payload);
        break;
      case 'zoneBranches':
        result = repository.zones.branches(zoneKind(body.zone));
        break;
      case 'zonePath':
        result = repository.zones.path(zoneKind(body.zone), zoneId(body.id));
        break;
      case 'systemFolderCounts':
        result = repository.zones.systemFolderCounts();
        break;
      case 'folders':
        result = repository.folders();
        break;
      case 'get':
        result = repository.getNode(str(body.id));
        break;
      case 'removalRoots': {
        if (!Array.isArray(body.ids) || body.ids.length > 10000 || !body.ids.every(validStudyId))
          throw Error(t('无效请求。'));
        result = directory.removalRoots(body.ids);
        break;
      }
      case 'openCard': {
        const openId = String(body.id || '');
        const opened = repository.getNodeForEditor(openId);

        if (opened && body.light === true) {
          result = { note: opened, anchors: [], highlights: null, cardSplit: null, flags: null };
          break;
        }
        if (!opened) {
          result = null;
          break;
        }
        let anchors = repository.anchors(openId);
        if (anchors.length > 256) {
          const qStamp = documentStamp(opened.content);
          const aStamp = opened.answer ? documentStamp(opened.answer) : '';
          anchors = anchors.map(entry => {
            const targetStamp = (entry.anchor.section ?? 'question') === 'answer' ? aStamp : qStamp;
            if (entry.anchor.ranges?.length && entry.anchor.stamp === targetStamp) {
              return { id: entry.id, anchor: { ...entry.anchor, prefix: '', suffix: '' } };
            }
            return entry;
          });
        }
        result = {
          note: opened,
          anchors,
          highlights: repository.getSetting('highlights:' + openId) ?? null,
          cardSplit: repository.getSetting('cardSplit:' + openId) ?? null,
          flags: study.nodeState(openId),
        };
        break;
      }
      case 'path':
        result = repository.path(str(body.id));
        break;
      case 'anchors':
        result = repository.anchors(str(body.id));
        break;

      case 'setAnchor':
        result = repository.setAnchor(readAnchorSet(payload));
        break;

      case 'setDirectedHighlight': {
        const input = readDirectedHighlight(payload);
        result = repository.transaction(() => {
          if (input.prerequisite === 'parent' || input.prerequisite === 'child')
            relations.addPrerequisite(input.sourceId, input.targetId, input.prerequisite);
          return repository.setDirectedHighlight(input);
        });
        if (input.prerequisite) study.invalidate();
        break;
      }

      case 'removeHighlight':
        result = repository.removeHighlight(readHighlightRemoval(payload));
        break;
      case 'pasteHighlight': {
        const input = readHighlightMove(payload),
          pasted = repository.pasteHighlight(input);
        result = highlightMovePublication(
          { ...pasted, undo: signedHighlightMove(pasted.undo) },
          repository.getNode(input.targetId)!,
          pasted.undo,
        );
        study.register(input.targetId);
        directory.invalidate();
        await study.hierarchyChanged();
        break;
      }
      case 'undoHighlightPaste': {
        const undo = readHighlightMoveUndo(payload),
          restored = repository.undoHighlightPaste(undo);
        result = highlightMovePublication(restored, repository.getNode(undo.targetId)!, undo);
        study.register(undo.targetId);
        directory.invalidate();
        await study.hierarchyChanged();
        break;
      }
      case 'save': {
        const input = readSaveInput(payload);
        result = repository.save(input);
        study.register(input.id);
        study.invalidate();
        scheduleFtsFlush();
        break;
      }
      case 'saveImageOcclusion': {
        const input = readOcclusionInput(payload);
        const undo = saveImageOcclusion(repository, input, id => study.register(id));
        const publication: ImageOcclusionPublication = {
          undo: { ...undo, sourceId: input.id, assetId: parseAssetEmbed(input.token)!.assetId },
          saved: savedOcclusionCards(repository, undo.changes),
          parents: undo.created.length ? [input.id] : [],
        };
        result = publication;
        directory.invalidate();
        study.invalidate();
        break;
      }
      case 'undoImageOcclusion': {
        const undo = readOcclusionUndo(payload);
        const parents = validateOcclusionUndo(repository, undo);
        undoImageOcclusion(repository, undo);
        const publication: ImageOcclusionPublication = {
          saved: savedOcclusionCards(repository, undo.changes),
          parents,
        };
        result = publication;
        directory.invalidate();
        study.invalidate();
        break;
      }
      case 'create':
      case 'createMemoryChild': {
        const createInput = action === 'create' ? readCreateRequest(payload) : undefined;
        const memoryInput = action === 'createMemoryChild' ? readCreateMemoryChild(payload) : undefined;
        const explicitCreateTitle =
          createInput?.kind !== 'folder' && createInput?.title?.trim()
            ? repository.uniqueCardTitle(createInput.title.trim())
            : undefined;
        const explicitMemoryTitle = memoryInput?.title?.trim()
          ? repository.uniqueCardTitle(memoryInput.title.trim())
          : undefined;
        const prerequisite = createInput?.prerequisite;
        const wrapId = createInput?.wrapId;
        const created = repository.transaction(() => {
          if (prerequisite !== undefined) {
            if (prerequisite !== 'child' && prerequisite !== 'parent') throw Error(t('先修设置无效。'));
            if (
              createInput?.kind !== 'cloze' ||
              typeof createInput.sourceId !== 'string' ||
              repository.getNode(createInput.sourceId)?.kind !== 'cloze'
            )
              throw Error(t('请选择检测卡。'));
            if (
              !(
                typeof createInput.from === 'number' &&
                typeof createInput.to === 'number' &&
                createInput.to > createInput.from
              )
            )
              throw Error(t('选区无效。'));
          }
          const created = createInput
            ? repository.create(explicitCreateTitle ? { ...createInput, title: explicitCreateTitle } : createInput)
            : relations.createChild(memoryInput!.id, explicitMemoryTitle ?? memoryInput!.title, memoryInput!.kind);
          if (wrapId !== undefined) {
            const wrapped = typeof wrapId === 'string' ? repository.getNode(wrapId) : null;
            if (
              !wrapped ||
              wrapped.kind === 'folder' ||
              created.node.kind === 'folder' ||
              wrapped.parentId !== created.node.parentId
            )
              throw Error(t('卡片位置已变化，请重试。'));
            repository.move(wrapId, created.node.id, undefined, undefined, true);
          }
          study.register(created.node.id);
          if (prerequisite && createInput?.sourceId)
            relations.addPrerequisite(createInput.sourceId, created.node.id, prerequisite);
          repository.setSetting('studySeededV3', true);
          return created;
        });
        directory.invalidate();
        if (prerequisite) study.invalidate();
        if (wrapId || created.node.kind === 'folder') await study.hierarchyChanged();
        scheduleFtsFlush();
        result = created;
        break;
      }
      case 'convertHighlight':
        result = relations.convertHighlight(readHighlightConversion(payload));
        if (result) study.invalidate();
        break;
      case 'cardRelations':
        result = relations.list(str(body.id));
        break;
      case 'memoryTree':
        result = handleMemoryTree(relationDeps(), payload);
        break;
      case 'searchRelatedCards':
        result = relations.search(
          str(body.id),
          str(body.query),
          false,
          body.scope as Parameters<CardRelations['search']>[3],
        );
        break;
      case 'searchPrerequisites':
        result = relations.search(str(body.id), str(body.query), false);
        break;
      case 'setPrerequisite': {
        const { id, prerequisiteId, mode, expected } = body;
        if (
          !validStudyId(id) ||
          !validStudyId(prerequisiteId) ||
          !validPrerequisiteMode(mode) ||
          !validPrerequisiteMode(expected)
        )
          invalidStudyRequest();
        result = study.setPrerequisite({ id, prerequisiteId, mode, expected });
        break;
      }
      case 'addRelatedCard': {
        const input = readRelatedCard(payload);
        result = relations.addRelated(input.id, input.targetId, input.relation);
        break;
      }
      case 'addMemoryChild':
        result = handleAddMemoryChild(relationDeps(), payload);
        break;
      case 'addHighlightMemoryRelation': {
        result = relations.addHighlightMemoryRelation(readHighlightMemoryRelation(payload));
        if (result) study.invalidate();
        break;
      }
      case 'addMemoryPrerequisites':
        result = handleAddMemoryPrerequisites(relationDeps(), payload);
        break;
      case 'moveMemoryChild': {
        const moved = relations.moveMemoryChild(relationId(body.id), relationId(body.parentId));
        result = moved;
        if (moved.changed) study.invalidate();
        break;
      }
      case 'dropMemoryChild':
        result = relations.dropMemoryChild(relationId(body.draggedId), relationId(body.targetId));
        study.invalidate();
        break;
      case 'dropMemoryParent':
        result = relations.dropMemoryParent(relationId(body.draggedId), relationId(body.targetId));
        study.invalidate();
        break;
      case 'relateMemoryCards':
        result = handleRelateMemoryCards(relationDeps(), payload);
        break;
      case 'restoreMemoryEdges':
        result = handleRestoreMemoryEdges(relationDeps(), payload);
        break;
      case 'memoryEdges':
        result = relations.memoryEdges(Array.isArray(body.ids) ? (body.ids as string[]) : []);
        break;
      case 'removeCurrentCardRelations':
        result = handleRemoveCurrentCardRelations(relationDeps(), payload);
        break;
      case 'restoreCardRelations':
        result = handleRestoreCardRelations(relationDeps(), payload);
        break;
      case 'removeAllCardRelations':
        result = relations.removeAll(relationId(body.id));
        if (result) study.invalidate();
        break;
      case 'removeCardRelation': {
        const edge = relationKey(body.relation);
        result = relations.remove(relationId(body.id), edge);
        if (result && edge.kind === 'memory') study.invalidate();
        break;
      }
      case 'rename': {
        const input = readRenameRequest(payload);
        const folder = repository.getNode(input.id)?.kind === 'folder';
        result = repository.rename(input.id, input.title);

        if (folder) {
          directory.invalidate();
          await study.hierarchyChanged();
        } else study.invalidate();
        break;
      }
      case 'move':
      case 'restoreMove':
      case 'moveCards':
      case 'restoreMovedCards':
      case 'moveAsParent':
      case 'restoreParentMove':
      case 'placeDirectCards':
      case 'undoDirectCards': {
        const change = writeDirectoryMove(repository, action, payload);
        if (change.affectedParents.length) {
          directory.invalidate();
          await study.hierarchyChanged();
        }
        result = change;
        break;
      }
      case 'remove': {
        const { id: nodeId, mode } = readRemoval(payload);
        result = repository.remove(nodeId, mode);
        directory.invalidate();
        await study.hierarchyChanged();
        break;
      }
      case 'undoCreation': {
        const nodeId = readTrashId(payload);
        const isFolder = repository.getNode(nodeId)?.kind === 'folder';
        result = repository.undoCreation(nodeId);
        directory.invalidate();
        if (isFolder) await study.hierarchyChanged();
        else study.invalidate();
        break;
      }
      case 'search':
        result = repository.search(
          str(body.query),
          body.kind === 'cloze' || body.kind === 'material' ? body.kind : undefined,
        );
        break;

      case 'cardTags':
        result = repository
          .query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag')
          .all(String(body.id))
          .map(row => String(row.tag));
        break;

      case 'leechCount':
        result = study.leechLapses(String(body.id));
        break;
      case 'addCardTag': {
        if (!studyRecord(payload) || !validStudyId(payload.id) || typeof payload.tag !== 'string')
          invalidStudyRequest();
        const cardId = payload.id,
          tags = splitTags(payload.tag);
        if (tags.length)
          repository.transaction(() => {
            for (const tag of tags) study.setCardTag(cardId, tag, true);
          });
        result = tags.length;
        break;
      }
      case 'removeCardTag':
        if (
          !studyRecord(payload) ||
          !validStudyId(payload.id) ||
          typeof payload.tag !== 'string' ||
          !payload.tag.trim()
        )
          invalidStudyRequest();
        study.setCardTag(payload.id, payload.tag, false);
        result = true;
        break;
      case 'catalog':
        result = catalog.list(body as Parameters<CardCatalog['list']>[0]);
        break;
      case 'catalogTree':
        result = catalog.tree(body as Parameters<CardCatalog['tree']>[0]);
        break;
      case 'settingGet': {
        const input = readSettingRead(payload);
        result = repository.getSetting(input.key);
        break;
      }
      case 'settingSet': {
        const input = readSettingWrite(payload);
        repository.setSetting(input.key, input.value);
        break;
      }
      case 'syncSaveSettings': {
        const input = readSyncSettingsSave(payload);
        repository.transaction(() => {
          repository.setSetting('syncSettings', input.config);
          repository.setSetting('syncSecret', input.secret);
          repository.setSetting('syncDeviceName', input.name);
        });
        break;
      }
      case 'nodeMetadata': {
        if (!studyRecord(payload) || typeof payload.id !== 'string' || !studyRecord(payload.patch))
          throw Error(t('元数据无效。'));
        const patch = payload.patch;
        if (JSON.stringify(patch).length > 8192) throw Error(t('元数据过大。'));
        if (patch.launch !== undefined && patch.launch !== null) {
          const launch = patch.launch as { command?: unknown; args?: unknown; cwd?: unknown };
          if (typeof launch !== 'object' || Array.isArray(launch)) throw Error(t('启动配置无效。'));
          if (typeof launch.command !== 'string' || !launch.command.trim() || launch.command.length > 512)
            throw Error(t('启动命令无效。'));
          if (
            launch.args !== undefined &&
            (!Array.isArray(launch.args) ||
              launch.args.length > 20 ||
              launch.args.some(value => typeof value !== 'string' || value.length > 512))
          )
            throw Error(t('启动参数无效。'));
          if (launch.cwd !== undefined && (typeof launch.cwd !== 'string' || launch.cwd.length > 1024))
            throw Error(t('工作目录无效。'));
        }
        result = repository.setNodeMetadata(payload.id, patch);
        break;
      }
      case 'asset':
        result = repository.getAsset(str(body.id));
        break;
      case 'importAsset':
        result = importAsset(repository, readImportAsset(payload).path);
        break;
      case 'preview':
        result = await imagePreview(repository, str(body.id), body.bound as number | undefined);
        break;
      case 'configGet':
        result = study.config();
        break;
      case 'configSave': {
        if (!studyRecord(body.settings) || !studyRecord(body.shortcuts)) invalidStudyRequest();
        const before = study.config().settings.defaultFolderName;
        result = await study.saveConfig({ settings: body.settings, shortcuts: body.shortcuts });
        const after = study.config().settings.defaultFolderName;

        if (after && after !== before) {
          repository.renameDefaultFolder(after);
          directory.invalidate();
          await study.hierarchyChanged();
        }
        break;
      }
      case 'deckConfig': {
        if (!validStudyId(body.folderId)) invalidStudyRequest();
        result = study.deckConfig(body.folderId);
        break;
      }
      case 'deckConfigSave': {
        const { folderId, overrides } = body;
        if (!validStudyId(folderId) || (overrides !== null && !studyRecord(overrides))) invalidStudyRequest();
        result = await study.saveDeckConfig({ folderId, overrides });
        break;
      }
      case 'folderCounts':
        result = study.folderCounts();
        break;
      case 'reviewDeckCounts':
        result = study.reviewDeckCounts();
        break;
      case 'nodeStudy': {
        if (!validStudyId(body.id)) invalidStudyRequest();
        result = study.nodeState(body.id);
        break;
      }
      case 'setPriority': {
        const { id, priority, reading } = body;
        if (!validStudyId(id) || (priority !== null && typeof priority !== 'number')) invalidStudyRequest();
        let readingInput: Parameters<StudyService['setPriority']>[2];
        if (reading !== undefined) {
          if (
            !studyRecord(reading) ||
            typeof reading.position !== 'number' ||
            !Number.isFinite(reading.position) ||
            reading.position < 0
          )
            invalidStudyRequest();
          validateStudySubmission(reading);
          readingInput = reading as Parameters<StudyService['setPriority']>[2];
        }
        result = study.setPriority(id, priority, readingInput);
        break;
      }
      case 'enrollReadingCard': {
        const input = payload as StudyActions['enrollReadingCard']['input'];
        validateStudySubmission(input);
        if (
          !validStudyId(input.id) ||
          (input.memoryMode !== 'preserve' && input.memoryMode !== 'new') ||
          (input.useDefaultDeck !== undefined && input.useDefaultDeck !== true)
        )
          invalidStudyRequest();
        result = study.enrollReading(input);
        break;
      }
      case 'undoReadingEnrollment': {
        const { sessionId, previousDeckId } = body;
        if (
          (sessionId !== undefined && !validStudyId(sessionId)) ||
          (previousDeckId !== undefined && (!validStudyId(previousDeckId) || !isReviewDeckId(previousDeckId)))
        )
          invalidStudyRequest();
        const change = validateStudyChange(body.change);
        if (
          change.before.review?.enabled !== 0 ||
          change.before.reading.enabled !== 1 ||
          change.after.review?.enabled !== 1 ||
          change.after.reading.enabled !== 0
        )
          invalidStudyRequest();
        result = study.undoReadingEnrollment(change, sessionId, previousDeckId);
        break;
      }
      case 'setStudyEnabled': {
        const { id, enabled, memoryMode } = body;
        if (
          !validStudyId(id) ||
          typeof enabled !== 'boolean' ||
          (memoryMode !== undefined && memoryMode !== 'preserve' && memoryMode !== 'new')
        )
          invalidStudyRequest();
        result = study.setEnabled(id, enabled, memoryMode);
        break;
      }
      case 'buryCard':
        validateStudySubmission(payload);
        result = study.buryActive(payload as Parameters<StudyService['buryActive']>[0]);
        break;
      case 'undoBuryCard': {
        if (!validStudyId(body.sessionId)) invalidStudyRequest();
        result = study.undoBury(validateStudyChange(body.change), body.sessionId);
        break;
      }
      case 'setCardHold': {
        const { id, hold } = body;
        if (!validStudyId(id) || typeof hold !== 'boolean') invalidStudyRequest();
        result = study.setHold(id, hold);
        break;
      }
      case 'setStudyEnabledBatch': {
        const { ids, enabled } = body;
        if (!Array.isArray(ids) || !ids.every(validStudyId) || typeof enabled !== 'boolean') invalidStudyRequest();
        result = study.setEnabledBatch(ids, enabled);
        break;
      }
      case 'restoreStudyEnabledBatch': {
        const { changes, preserveBurial } = body;
        if (!Array.isArray(changes) || (preserveBurial !== undefined && typeof preserveBurial !== 'boolean'))
          invalidStudyRequest();
        result = study.restoreEnabledBatch(changes.map(validateStudyChange), preserveBurial);
        break;
      }
      case 'setPushEnabled': {
        const { id, enabled } = body;
        if (!validStudyId(id) || typeof enabled !== 'boolean') invalidStudyRequest();
        result = study.setPushEnabled(id, enabled);
        break;
      }
      case 'setReadingPosition': {
        if (!validStudyId(body.id)) invalidStudyRequest();
        result = study.setReadingPosition(body.id, body.position as Parameters<StudyService['setReadingPosition']>[1]);
        break;
      }
      case 'changeKind': {
        const input = readKindChange(payload);
        result = study.changeKind(input.id, input.kind);
        directory.invalidate();
        break;
      }
      case 'cardInfo':
        result = study.cardInfo(body as Parameters<StudyService['cardInfo']>[0]);
        break;
      case 'statistics': {
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        const filter = query
          ? buildWhere(
              {
                now: () => Date.now(),
                dayStartNow: () => dayStartMs(Date.now(), study.config().settings.dayStartHour),
              },
              { query, kinds: [], statuses: [], conflictIds: [] },
            )
          : undefined;
        result = study.statistics({ ...body, query, filter } as Parameters<StudyService['statistics']>[0]);
        break;
      }
      case 'assetUsage':
        result = { ...repository.assetUsage(readAssetTrashLimit(payload)), dir: join(repository.dataDir, 'assets') };
        break;
      case 'assetTrashUnused':
        validateAssetTrashEmpty(payload);
        result = repository.trashUnusedAssets();
        break;
      case 'assetTrashList':
        validateAssetTrashEmpty(payload);
        result = repository.trashedAssets();
        break;
      case 'assetRestore':
        result = repository.restoreAsset(readAssetTrashId(payload));
        break;
      case 'assetPurge':
        result = repository.purgeTrashedAsset(readAssetTrashId(payload));
        break;
      case 'graphData':
        result = queryGraphData(repository, body as Parameters<typeof queryGraphData>[1]);
        break;

      case 'readingStatistics': {
        const query = typeof body.query === 'string' ? body.query.trim() : '';
        const filter = query
          ? buildWhere(
              {
                now: () => Date.now(),
                dayStartNow: () => dayStartMs(Date.now(), study.config().settings.dayStartHour),
              },
              { query, kinds: [], statuses: [], conflictIds: [] },
            )
          : undefined;
        result = study.readingStatistics({ ...body, query, filter } as Parameters<
          StudyService['readingStatistics']
        >[0]);
        break;
      }

      case 'optimizeDeck':
        result = await optimizeParameters(repository, {
          ...body,
          nextDayStartsAt: study.config().settings.dayStartHour,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        } as Parameters<typeof optimizeParameters>[1]);
        break;
      case 'optimizeDeckApply':
        result = await handleOptimizeDeckApply(repository, study, payload);
        break;

      case 'optimizeDeckList':
        result = listOptimizationDecks(repository);
        break;

      case 'retentionReport':
        result = retentionReport(repository, body as Parameters<typeof retentionReport>[1]);
        break;

      case 'simulateWorkload':
        result = await study.simulateWorkload(typeof body.folderId === 'string' ? body.folderId : null);
        break;
      case 'importAnkiExport': {
        const input = readImportAnkiExport(payload);
        result = importAnkiExport(repository, input.bundle, input.media, true);
        directory.invalidate();
        await study.hierarchyChanged();
        scheduleFtsFlush(200);
        break;
      }
      case 'importAnkiSource': {
        const input = readImportSourcePath(payload);
        result = importAnkiSource(repository, input.sourcePath);
        directory.invalidate();
        await study.hierarchyChanged();
        scheduleFtsFlush(200);
        break;
      }
      case 'mergeLibrary': {
        const input = payload as { sourceLibraryDir?: unknown; libraryName?: unknown } | null;
        if (!input || typeof input.sourceLibraryDir !== 'string' || !input.sourceLibraryDir.trim()) {
          throw Error(t('缺少资料库来源路径。'));
        }
        const name = typeof input.libraryName === 'string' ? input.libraryName : '';
        result = mergeLibraryIntoRepository(repository, input.sourceLibraryDir, name);
        directory.invalidate();
        await study.hierarchyChanged();
        scheduleFtsFlush(200);
        break;
      }
      case 'mergeIntoTargetLibrary': {
        const input = payload as {
          sourceLibraryDir?: unknown;
          targetLibraryDir?: unknown;
          libraryName?: unknown;
        } | null;
        if (
          !input ||
          typeof input.sourceLibraryDir !== 'string' ||
          !input.sourceLibraryDir.trim() ||
          typeof input.targetLibraryDir !== 'string' ||
          !input.targetLibraryDir.trim()
        ) {
          throw Error(t('缺少资料库来源路径。'));
        }
        const name = typeof input.libraryName === 'string' ? input.libraryName : '';
        const targetRepo = new Repository(input.targetLibraryDir);
        try {
          result = mergeLibraryIntoRepository(targetRepo, input.sourceLibraryDir, name);
        } finally {
          targetRepo.close();
        }
        break;
      }
      case 'exportCardsStage': {
        const input = payload as { ids?: unknown; targetLibraryDir?: unknown } | null;
        if (
          !input ||
          !Array.isArray(input.ids) ||
          typeof input.targetLibraryDir !== 'string' ||
          !input.targetLibraryDir.trim()
        ) {
          throw Error(t('无效请求。'));
        }
        const ids = input.ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
        result = exportSelectedCardsToDirectory(repository, ids, input.targetLibraryDir);
        break;
      }
      case 'removeExportedCards': {
        const input = payload as { cardIds?: unknown; folderIds?: unknown } | null;
        if (!input || !Array.isArray(input.cardIds) || !Array.isArray(input.folderIds)) {
          throw Error(t('无效请求。'));
        }
        const cardIds = input.cardIds.filter((item): item is string => typeof item === 'string');
        const folderIds = input.folderIds.filter((item): item is string => typeof item === 'string');
        result = removeExportedNodes(repository, cardIds, folderIds);
        directory.invalidate();
        await study.hierarchyChanged();
        scheduleFtsFlush(200);
        break;
      }
      case 'importMarkdownToSystem': {
        const input = readImportSourcePath(payload);
        result = importMarkdownToSystem(repository, input.sourcePath);
        directory.invalidate();
        await study.hierarchyChanged();
        scheduleFtsFlush(200);
        break;
      }

      case 'syncIdsAll': {
        const index = getEventIndex();
        const studyChanges = body.studyChanges === 1;
        const eventReceipts = body.eventReceipts === 1;
        const discardReceipts = eventReceipts && body.discardReceipts === 1;
        if (body.digestOnly === true) result = index.digest(studyChanges, eventReceipts, discardReceipts);
        else result = eventReceipts ? index.listing(studyChanges, discardReceipts) : index.ids(studyChanges);
        break;
      }
      case 'syncOps':
        result = collectSyncOps(repository, Array.isArray(body.ids) ? (body.ids as string[]) : []);
        break;
      case 'syncOpIndex':
        result = syncOpIndexId(repository);
        break;
      case 'syncOpsStreamMax':
        result = maxSyncOpSeq(repository);
        break;
      case 'syncOpsStream': {
        const sinceSeq = Number(body.sinceSeq);
        const limit = Number(body.limit);
        const indexId = String(body.indexId ?? '');
        if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0 || !Number.isSafeInteger(limit) || limit < 1)
          throw Error(t('同步游标无效。'));
        const streamIndex = syncOpIndexId(repository);
        if (indexId && indexId !== streamIndex)
          result = { indexId: streamIndex, ops: [], nextSeq: 0, reset: true, more: false };
        else {
          const window = syncOpWindow(repository, sinceSeq, Math.min(limit, 5000), body.studyChanges === 1);
          result = {
            indexId: streamIndex,
            ops: collectSyncOps(repository, window.ids),
            nextSeq: window.nextSeq,
            more: window.more,
          };
        }
        break;
      }
      case 'syncOpCursor': {
        const deviceId = String(body.deviceId ?? '');
        const indexId = String(body.indexId ?? '');
        if (!deviceId || !indexId) throw Error(t('同步游标无效。'));
        if (body.seq === undefined) result = readSyncOpCursor(repository, deviceId, indexId);
        else {
          writeSyncOpCursor(repository, deviceId, indexId, Number(body.seq));
          result = Number(body.seq);
        }
        break;
      }
      case 'syncApplyOps': {
        const applied = applySyncOps(
          repository,
          Array.isArray(body.ops) ? (body.ops as Parameters<typeof applySyncOps>[1]) : [],
        );
        if (applied.zonesChanged) {
          directory.invalidate();
          await study.hierarchyChanged();
        } else study.invalidate();
        result = applied;
        break;
      }
      case 'syncReplayPending': {
        const replayed = replayPendingSyncOps(repository);
        if (replayed.zonesChanged) {
          directory.invalidate();
          await study.hierarchyChanged();
        } else study.invalidate();
        result = replayed;
        break;
      }
      case 'syncSettingsExport':
        result = repository.exportSyncedSettings(body.deviceId ? String(body.deviceId) : undefined);
        break;
      case 'syncSettingsReceive': {
        result = await study.applySyncedSettings(
          () =>
            repository.receiveSyncedSettings(
              Array.isArray(body.snapshots) ? body.snapshots : [],
              String(body.peer || ''),
              body.deviceId ? String(body.deviceId) : undefined,
            ),
          received => received.applied.length > 0,
        );
        break;
      }
      case 'syncSettingsConflicts':
        result = repository.listSettingsConflicts();
        break;
      case 'syncSettingsResolve': {
        const input = readSyncSettingsResolve(payload);
        result = await study.applySyncedSettings(
          () => repository.resolveSettingsConflict(input.key, input.choice, Date.now(), input.deviceId),
          () => true,
        );
        break;
      }
      case 'syncContentList':
        result = handleSyncContentList(syncDeps(), payload);
        break;
      case 'syncContentPeerSeq':
        result = contentJournal().peerSeq(String(body.deviceId || ''), String(body.indexId || ''));
        break;
      case 'syncContentPeerSeqSave': {
        const input = readSyncContentCursor(payload);
        contentJournal().savePeerSeq(input.deviceId, input.indexId, input.seq);
        result = true;
        break;
      }
      case 'syncContentPrepareFull':
        result = contentJournal().prepareFullSync();
        break;
      case 'syncContentAcknowledge': {
        const input = readSyncContentCursor(payload);
        result = contentJournal().acknowledge(input.deviceId, input.indexId, input.seq);
        break;
      }
      case 'syncPendingCounts':
        result = handleSyncPendingCounts(syncDeps());
        break;
      case 'syncContentGc': {
        const garbage = contentJournal().collectGarbage(body as Parameters<ContentJournal['collectGarbage']>[0]);
        result = {
          ...garbage,
          memory: collectMemoryGarbage(
            repository,
            Date.now(),
            Number(body.olderThanMs) > 0 ? Number(body.olderThanMs) : undefined,
          ),
        };
        break;
      }
      case 'syncContentRead':
        result = contentJournal().readVersions(body.ids as Parameters<ContentJournal['readVersions']>[0]);
        break;
      case 'syncContentMissing':
        result = contentJournal().missingVersionIds(body.ids as Parameters<ContentJournal['missingVersionIds']>[0]);
        break;
      case 'syncContentReceive':
        contentJournal().receive(body.versions as Parameters<ContentJournal['receive']>[0]);
        result = true;
        break;
      case 'syncContentConflicts':
        result = contentJournal().listConflicts(true);
        break;
      case 'syncResolveStructure':
        result = await handleSyncResolveStructure(syncDeps(), payload);
        break;
      case 'syncChooseContent':
        result = await handleSyncChooseContent(syncDeps(), payload);
        break;
      case 'syncDiscardContent':
        result = await handleSyncDiscardContent(syncDeps(), payload);
        break;
      case 'syncContentAssetRead':
        result = contentAssets().read(
          body.id as Parameters<ContentAssets['read']>[0],
          body.offset as Parameters<ContentAssets['read']>[1],
        );
        break;
      case 'syncContentAssetReceive':
        result = contentAssets().receive(
          body.id as Parameters<ContentAssets['receive']>[0],
          body.chunk as Parameters<ContentAssets['receive']>[1],
        );
        break;
      case 'syncContentAssetAbort':
        contentAssets().abort(body.id as Parameters<ContentAssets['abort']>[0]);
        result = true;
        break;
      case 'syncContentAssetResume':
        result = contentAssets().resume(body.id as Parameters<ContentAssets['resume']>[0]);
        break;
      case 'syncContentApply':
        result = await handleSyncContentApply(syncDeps(), payload);
        break;

      case 'syncConflictRecords':
        result = storedScheduleConflicts(repository).filter(
          record => Boolean(body.includeArchived) || !record.archived || syncDecisionDispute(repository, record.detail),
        );
        break;
      case 'syncRememberConflict': {
        const input = readSyncRememberConflict(payload);
        rememberScheduleConflict(repository, input.detail, input.peer, input.file);
        result = true;
        break;
      }
      case 'syncArchiveConflict': {
        const input = readSyncArchiveConflict(payload);
        archiveScheduleConflict(repository, input.file, input.reason);
        result = true;
        break;
      }
      case 'syncConflictObsolete':
        result = isObsoleteConflict(repository, body.conflict as Parameters<typeof isObsoleteConflict>[1]);
        break;
      case 'syncConflictResolutions': {
        const items = Array.isArray(body.items)
          ? (body.items as Array<{ file: string; detail: Parameters<typeof syncDecisionFor>[1] }>)
          : [];
        result = Object.fromEntries(
          items
            .filter(item => isConflictFile(item.file))
            .map(item => [
              item.file,
              {
                resolution:
                  syncDecisionFor(repository, item.detail) ?? repository.getSetting(conflictResolutionKey(item.file)),
                dispute: syncDecisionDispute(repository, item.detail),
              },
            ]),
        );
        break;
      }
      case 'syncResolveConflict': {
        const input = readSyncResolveConflict(payload);
        result = resolveSyncConflict(repository, input.file, input.conflict, input.choice);
        study.invalidate();
        break;
      }
      case 'syncDecisions':
        result = collectSyncDecisions(repository);
        break;
      case 'syncApplyDecisions':
        result = applySyncDecisions(repository, body.decisions as Parameters<typeof applySyncDecisions>[1]);
        study.invalidate();
        break;
      case 'syncLegacyDecisions':
        result = repository
          .query("SELECT key,value FROM settings WHERE key GLOB 'syncResolution:*'")
          .all()
          .map(row => ({
            file: String(row.key).slice('syncResolution:'.length),
            choice: JSON.parse(String(row.value)).choice,
          }));
        break;
      case 'reviewStart':
        result = handleReviewStart(study, payload);
        break;
      case 'reviewStop':
        result = handleReviewStop(study, payload);
        break;
      case 'reviewRefresh':
        result = handleReviewRefresh(study, payload);
        break;
      case 'reviewFocus':
        result = handleReviewFocus(study, payload);
        break;
      case 'pauseCard':
        validateStudySubmission(payload);
        result = study.pauseActive(payload as Parameters<StudyService['pauseActive']>[0]);
        break;
      case 'undoPauseCard':
        result = handleUndoPauseCard(study, payload);
        break;
      case 'reviewGrade':
        result = handleReviewGrade(study, payload);
        break;
      case 'reviewAgainDependents':
        validateStudySubmission(payload);
        result = study.againDependents(payload as Parameters<StudyService['againDependents']>[0]);
        break;
      case 'recordForgotten': {
        if (!validStudyId(body.id)) invalidStudyRequest();
        result = study.recordForgotten(body.id);
        break;
      }
      case 'resetMemory': {
        if (!validStudyId(body.id)) invalidStudyRequest();
        result = study.resetMemory(body.id);
        break;
      }
      case 'clearMemoryHistory': {
        if (!validStudyId(body.id)) invalidStudyRequest();
        result = study.clearMemoryHistory(body.id);
        break;
      }
      case 'reviewUndo':
        result = handleReviewUndo(study, payload);
        break;

      case 'readingUnqueue': {
        if (!validStudyId(body.id)) invalidStudyRequest();
        result = study.unqueue(body.id);
        break;
      }
      case 'trashList':
        result = repository.trashList(Number(body.limit) || 200);
        break;
      case 'trashRestore':
        result = repository.trashRestore(readTrashId(payload));
        directory.invalidate();
        await study.hierarchyChanged();
        break;
      case 'trashPurge':
        repository.trashPurge(readTrashId(payload));
        result = true;
        study.invalidate();
        break;
      case 'trashCleanup':
        result = repository.trashCleanup(
          Date.now(),
          readRetentionDays(payload) ?? study.config().settings.trashRetentionDays,
        );
        study.invalidate();
        break;
      case 'close':
        if (!closed) {
          closed = true;
          if (ftsFlushTimer) {
            clearTimeout(ftsFlushTimer);
            ftsFlushTimer = null;
          }
          eventIndex = null;
          assets?.close();
          repository.close();
        }
        result = true;
        break;
      default:
        throw Error(t('无效的数据操作。'));
    }
    postReply({ id, result });
  } catch (error) {
    postReply({ id, error: error instanceof Error ? t(error.message) : String(error) });
  }
}
