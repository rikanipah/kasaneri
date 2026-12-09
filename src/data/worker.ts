import {storedScheduleConflicts,rememberScheduleConflict,archiveScheduleConflict} from '../sync/conflict-store';
import {parentPort,workerData} from 'node:worker_threads';
import { DEFAULT_LOCALE, parseLocale, setLocale, t } from '../core/i18n';
import { splitTags } from '../core/tags';
import {isReviewDeckId} from '../core/model';
import {join} from 'node:path';
import {Repository} from './database';
import {StudyService} from '../study/study';
import {CardCatalog} from '../catalog';
import {buildWhere} from '../catalog/where';
import {dayStartMs} from '../core/study-day';
import {documentStamp} from '../content/anchors';
import {CardRelations} from './card-relations';
import {DirectoryProjection} from '../folders/directory';
import {importAsset,importVault} from './import-vault';
import {seedDefaultLibrary} from './seed-library';
import {existsSync} from 'node:fs';
import {imagePreview} from './image-preview';
import {saveImageOcclusion,undoImageOcclusion} from './image-occlusion';
import {parseAssetEmbed} from '../core/image-occlusion';
import {listOptimizationDecks,optimizeParameters,retentionReport} from '../study/optimizer';
import {importAnkiExport} from './import-anki';
import {importAnkiSource} from './import-anki-package';
import {importMarkdownToSystem} from './import-markdown-system';
import {applySyncOps,createEventIndexReader,collectSyncOps,replayPendingSyncOps} from '../sync/engine';
import {ContentJournal} from '../sync/content-journal';
import {ContentAssets} from '../sync/content-assets';
import {collectMemoryGarbage} from '../sync/memory-ops';
import {writeDirectoryMove} from './directory-moves';
import {queryGraphData} from './graph';
import {applySyncDecisions,collectSyncDecisions,conflictResolutionKey,isConflictFile,isObsoleteConflict,resolveSyncConflict,syncDecisionFor,syncDecisionDispute} from '../sync/resolve-conflict';
import type {StudyActions} from '../study/contracts';
import {
  highlightMovePublication, invalidStudyRequest, readAnchorSet, readAssetTrashId, readAssetTrashLimit,
  readCreateMemoryChild, readCreateRequest, readDirectedHighlight, readHighlightConversion,
  readHighlightMemoryRelation, readHighlightMove, readHighlightMoveUndo, readHighlightRemoval,
  readImportAnkiExport, readImportAsset, readImportSourcePath, readKindChange, readOcclusionInput, readOcclusionUndo,
  readRelatedCard, readRemoval, readRenameRequest, readRetentionDays, readSaveInput, readSettingRead,
  readSettingWrite, readSyncArchiveConflict, readSyncContentCursor, readSyncRememberConflict,
  readSyncResolveConflict, readSyncSettingsResolve, readSyncSettingsSave, readTrashId, relationId,
  relationKey, savedOcclusionCards, signedHighlightMove, studyRecord, validateAssetTrashEmpty,
  validateOcclusionUndo, validateStudyChange, validateStudySubmission, validPrerequisiteMode,
  validStudyId, zoneId, zoneKind,
  type ImageOcclusionPublication,
} from './contracts';
import {handleAddMemoryChild,handleAddMemoryPrerequisites,handleMemoryTree,handleRelateMemoryCards,handleRemoveCurrentCardRelations,handleRestoreCardRelations,handleRestoreMemoryEdges} from './worker-relations';
import {
  handleOptimizeDeckApply,handleReviewFocus,handleReviewGrade,handleReviewRefresh,
  handleReviewStart,handleReviewStop,handleReviewUndo,handleUndoPauseCard,handleZoneAction,
} from './worker-study';
import {handleSyncChooseContent,handleSyncContentApply,handleSyncContentList,handleSyncDiscardContent,handleSyncPendingCounts,handleSyncResolveStructure} from './worker-sync';
const port=parentPort!;
setLocale(parseLocale(workerData.locale)??DEFAULT_LOCALE);
let repository:Repository,study:StudyService,catalog:CardCatalog,directory:DirectoryProjection,relations:CardRelations;
let eventIndex:ReturnType<typeof createEventIndexReader>;
let journal:ContentJournal|undefined;
let assets:ContentAssets|undefined;
const relationDeps=()=>({repository,relations,study});
const syncDeps=()=>({repository,directory,study,contentJournal});
function contentJournal():ContentJournal{
  if(workerData.contentSync!==true)throw Error(t('卡片内容同步未启用。'));
  return journal??=new ContentJournal(repository);
}
function contentAssets():ContentAssets{
  if(workerData.contentSync!==true)throw Error(t('卡片内容同步未启用。'));
  return assets??=new ContentAssets(repository);
}
const ready=(async()=>{

  const libraryDir=workerData.libraryDir||workerData.dataDir;
  repository=new Repository(libraryDir,String(workerData.trashDir||join(libraryDir,'..','trash')));

 repository.ensureDefaultFolder();
  if(!repository.getSetting('importComplete')&&workerData.sourceVault&&existsSync(workerData.sourceVault))importVault(repository,workerData.sourceVault);
  study=await StudyService.create(repository);catalog=new CardCatalog(repository);directory=new DirectoryProjection(repository);
  eventIndex=createEventIndexReader(repository);

  seedDefaultLibrary(repository,id=>study.register(id));
  relations=new CardRelations(repository);port.postMessage({ready:true,info:repository.info()});
})();
void ready.catch(error=>port.postMessage({fatal:error instanceof Error?error.message:String(error)}));
const requiredRequestPayload=new Set([
  'directoryPath','get','path','anchors','cardRelations','memoryTree','searchRelatedCards',
  'searchPrerequisites','memoryEdges','search','cardTags','leechCount','asset','preview',
]);
let messageChain=Promise.resolve();
let closed=false;
let ftsFlushTimer:ReturnType<typeof setTimeout>|null=null;
function scheduleFtsFlush():void{
  if(closed)return;
  if(ftsFlushTimer)clearTimeout(ftsFlushTimer);
  ftsFlushTimer=setTimeout(()=>{
    ftsFlushTimer=null;
    if(!closed&&repository){
      try{repository.flushFtsDirty();}catch{}
    }
  },2500);
  ftsFlushTimer.unref?.();
}
port.on('message',message=>{
  messageChain=messageChain.then(()=>handleMessage(message));
});

async function handleMessage(message:any){
  const {id,action,payload}=message??{};
  try{
    await ready;
    if(closed&&action!=='close')throw Error(t('资料库已关闭。'));
    let result:unknown;
    if(requiredRequestPayload.has(action)&&(!payload||typeof payload!=='object'||Array.isArray(payload)))throw Error(t('无效请求。'));
    switch(action){
      case 'info':result=repository.info();break;
      case 'children':result=directory.children(payload||{});break;
      case 'directoryBranches':result=directory.branches(payload?.types,payload?.maxNodes);break;
      case 'directoryPath':result=directory.path(payload.id,payload.types);break;
      case 'zoneContainers':result=repository.zones.listContainers(zoneKind(payload?.zone));break;
      case 'zoneChildren':
      case 'zoneCreateContainer':
      case 'zoneRenameContainer':
      case 'zoneMoveContainer':
      case 'zoneRemoveContainer':
      case 'zoneRestoreContainer':
      case 'zoneMoveCards':result=await handleZoneAction(repository,study,action,payload);break;
      case 'zoneBranches':result=repository.zones.branches(zoneKind(payload?.zone));break;
      case 'zonePath':result=repository.zones.path(zoneKind(payload?.zone),zoneId(payload.id));break;
      case 'systemFolderCounts':result=repository.zones.systemFolderCounts();break;
      case 'folders':result=repository.folders();break;
      case 'get':result=repository.getNode(payload.id);break;
      case 'removalRoots':{
        if(!Array.isArray(payload?.ids)||payload.ids.length>10000||!payload.ids.every(validStudyId))throw Error(t('无效请求。'));
        result=directory.removalRoots(payload.ids);
        break;
      }
      case 'openCard':{
        const openId=String(payload?.id||'');
        const opened=repository.getNodeForEditor(openId);

        if(opened&&payload?.light===true){result={note:opened,anchors:[],highlights:null,cardSplit:null,flags:null};break;}
        if(!opened){result=null;break;}
        let anchors=repository.anchors(openId);
        if(anchors.length>256){
          const qStamp=documentStamp(opened.content);
          const aStamp=opened.answer?documentStamp(opened.answer):'';
          anchors=anchors.map(entry=>{
            const targetStamp=(entry.anchor.section??'question')==='answer'?aStamp:qStamp;
            if(entry.anchor.ranges?.length&&entry.anchor.stamp===targetStamp){
              return {id:entry.id,anchor:{...entry.anchor,prefix:'',suffix:''}};
            }
            return entry;
          });
        }
        result={
          note:opened,
          anchors,
          highlights:repository.getSetting('highlights:'+openId)??null,
          cardSplit:repository.getSetting('cardSplit:'+openId)??null,
          flags:study.nodeState(openId),
        };
        break;
      }
      case 'path':result=repository.path(payload.id);break;
      case 'anchors':result=repository.anchors(payload.id);break;

      case 'setAnchor':result=repository.setAnchor(readAnchorSet(payload));break;

      case 'setDirectedHighlight':{
        const input=readDirectedHighlight(payload);
        result=repository.transaction(()=>{
          if(input.prerequisite==='parent'||input.prerequisite==='child')
            relations.addPrerequisite(input.sourceId,input.targetId,input.prerequisite);
          return repository.setDirectedHighlight(input);
        });
        if(input.prerequisite)study.invalidate();
        break;
      }

      case 'removeHighlight':result=repository.removeHighlight(readHighlightRemoval(payload));break;
      case 'pasteHighlight':{
        const input=readHighlightMove(payload),pasted=repository.pasteHighlight(input);
        result=highlightMovePublication({...pasted,undo:signedHighlightMove(pasted.undo)},repository.getNode(input.targetId)!,pasted.undo);
        study.register(input.targetId);
        directory.invalidate();
        await study.hierarchyChanged();
        break;
      }
      case 'undoHighlightPaste':{
        const undo=readHighlightMoveUndo(payload),restored=repository.undoHighlightPaste(undo);
        result=highlightMovePublication(restored,repository.getNode(undo.targetId)!,undo);
        study.register(undo.targetId);
        directory.invalidate();
        await study.hierarchyChanged();
        break;
      }
      case 'save':{const input=readSaveInput(payload);result=repository.save(input);study.register(input.id);study.invalidate();scheduleFtsFlush();break;}
      case 'saveImageOcclusion':{
        const input=readOcclusionInput(payload);
        const undo=saveImageOcclusion(repository,input,id=>study.register(id));
        const publication:ImageOcclusionPublication={
          undo:{...undo,sourceId:input.id,assetId:parseAssetEmbed(input.token)!.assetId},
          saved:savedOcclusionCards(repository,undo.changes),
          parents:undo.created.length?[input.id]:[],
        };
        result=publication;directory.invalidate();study.invalidate();break;
      }
      case 'undoImageOcclusion':{
        const undo=readOcclusionUndo(payload);
        const parents=validateOcclusionUndo(repository,undo);
        undoImageOcclusion(repository,undo);
        const publication:ImageOcclusionPublication={saved:savedOcclusionCards(repository,undo.changes),parents};
        result=publication;directory.invalidate();study.invalidate();break;
      }
      case 'create':
      case 'createMemoryChild':{
        const createInput=action==='create'?readCreateRequest(payload):undefined;
        const memoryInput=action==='createMemoryChild'?readCreateMemoryChild(payload):undefined;
        const explicitTitle=createInput?.kind!=='folder'?createInput?.title?.trim():undefined;
        if(explicitTitle&&repository.query("SELECT 1 FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' AND title=? LIMIT 1").get(explicitTitle)){
          throw Error(t('已经存在相同命名的卡片。'));
        }
        const prerequisite=createInput?.prerequisite;
        const wrapId=createInput?.wrapId;
        const created=repository.transaction(()=>{
          if(prerequisite!==undefined){
            if(prerequisite!=='child'&&prerequisite!=='parent')throw Error(t('先修设置无效。'));
            if(createInput?.kind!=='cloze'||typeof createInput.sourceId!=='string'||repository.getNode(createInput.sourceId)?.kind!=='cloze')
              throw Error(t('请选择检测卡。'));
            if(!(typeof createInput.from==='number'&&typeof createInput.to==='number'&&createInput.to>createInput.from))throw Error(t('选区无效。'));
          }
          const created=createInput?repository.create(createInput):relations.createChild(memoryInput!.id,memoryInput!.title,memoryInput!.kind);
          if(wrapId!==undefined){
            const wrapped=typeof wrapId==='string'?repository.getNode(wrapId):null;
            if(!wrapped||wrapped.kind==='folder'||created.node.kind==='folder'||wrapped.parentId!==created.node.parentId)
              throw Error(t('卡片位置已变化，请重试。'));
            repository.move(wrapId,created.node.id,undefined,undefined,true);
          }
          study.register(created.node.id);
          if(prerequisite&&createInput?.sourceId)relations.addPrerequisite(createInput.sourceId,created.node.id,prerequisite);
          repository.setSetting('studySeededV3',true);
          return created;
        });
        directory.invalidate();
        if(prerequisite)study.invalidate();
        if(wrapId||created.node.kind==='folder')await study.hierarchyChanged();
        scheduleFtsFlush();
        result=created;
        break;
      }
      case 'convertHighlight':result=relations.convertHighlight(readHighlightConversion(payload));if(result)study.invalidate();break;
      case 'cardRelations':result=relations.list(payload.id);break;
      case 'memoryTree':result=handleMemoryTree(relationDeps(),payload);break;
      case 'searchRelatedCards':result=relations.search(payload.id,payload.query,false,payload.scope);break;
      case 'searchPrerequisites':result=relations.search(payload.id,payload.query,false);break;
      case 'setPrerequisite':{
        const {id,prerequisiteId,mode,expected}=payload??{};
        if(!validStudyId(id)||!validStudyId(prerequisiteId)||!validPrerequisiteMode(mode)||!validPrerequisiteMode(expected))invalidStudyRequest();
        result=study.setPrerequisite({id,prerequisiteId,mode,expected});break;
      }
      case 'addRelatedCard':{
        const input=readRelatedCard(payload);
        result=relations.addRelated(input.id,input.targetId,input.relation);
        break;
      }
      case 'addMemoryChild':result=handleAddMemoryChild(relationDeps(),payload);break;
      case 'addHighlightMemoryRelation':{
        result=relations.addHighlightMemoryRelation(readHighlightMemoryRelation(payload));
        if(result)study.invalidate();
        break;
      }
      case 'addMemoryPrerequisites':result=handleAddMemoryPrerequisites(relationDeps(),payload);break;
      case 'moveMemoryChild':{
        const moved=relations.moveMemoryChild(relationId(payload?.id),relationId(payload?.parentId));
        result=moved;
        if(moved.changed)study.invalidate();
        break;
      }
      case 'dropMemoryChild':result=relations.dropMemoryChild(relationId(payload?.draggedId),relationId(payload?.targetId));study.invalidate();break;
      case 'dropMemoryParent':result=relations.dropMemoryParent(relationId(payload?.draggedId),relationId(payload?.targetId));study.invalidate();break;
      case 'relateMemoryCards':result=handleRelateMemoryCards(relationDeps(),payload);break;
      case 'restoreMemoryEdges':result=handleRestoreMemoryEdges(relationDeps(),payload);break;
      case 'memoryEdges':result=relations.memoryEdges(payload.ids||[]);break;
      case 'removeCurrentCardRelations':result=handleRemoveCurrentCardRelations(relationDeps(),payload);break;
      case 'restoreCardRelations':result=handleRestoreCardRelations(relationDeps(),payload);break;
      case 'removeAllCardRelations':result=relations.removeAll(relationId(payload?.id));if(result)study.invalidate();break;
      case 'removeCardRelation':{
        const edge=relationKey(payload?.relation);
        result=relations.remove(relationId(payload?.id),edge);
        if(result&&edge.kind==='memory')study.invalidate();
        break;
      }
      case 'rename':{
        const input=readRenameRequest(payload);
        const folder=repository.getNode(input.id)?.kind==='folder';
        result=repository.rename(input.id,input.title);

        if(folder){directory.invalidate();await study.hierarchyChanged();}
        else study.invalidate();
        break;
      }
      case 'move':
      case 'restoreMove':
      case 'moveCards':
      case 'restoreMovedCards':
      case 'moveAsParent':
      case 'restoreParentMove':
      case 'placeDirectCards':
      case 'undoDirectCards':{
        const change=writeDirectoryMove(repository,action,payload);
        if(change.affectedParents.length){directory.invalidate();await study.hierarchyChanged();}
        result=change;
        break;
      }
      case 'remove':{
        const {id:nodeId,mode}=readRemoval(payload);
        result=repository.remove(nodeId,mode);directory.invalidate();await study.hierarchyChanged();break;
      }
      case 'undoCreation':{
        const nodeId=readTrashId(payload);
        const isFolder=repository.getNode(nodeId)?.kind==='folder';
        result=repository.undoCreation(nodeId);
        directory.invalidate();
        if(isFolder)await study.hierarchyChanged();else study.invalidate();
        break;
      }
      case 'search':result=repository.search(payload.query,payload.kind==='cloze'||payload.kind==='material'?payload.kind:undefined);break;

      case 'cardTags':result=repository.query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag').all(String(payload.id)).map(row=>String(row.tag));break;

      case 'leechCount':result=study.leechLapses(String(payload.id));break;
      case 'addCardTag':{

        if(!studyRecord(payload)||!validStudyId(payload.id)||typeof payload.tag!=='string')invalidStudyRequest();
        const cardId=payload.id,tags=splitTags(payload.tag);
        if(tags.length)repository.transaction(()=>{for(const tag of tags)study.setCardTag(cardId,tag,true);});
        result=tags.length;break;
      }
      case 'removeCardTag':
        if(!studyRecord(payload)||!validStudyId(payload.id)||typeof payload.tag!=='string'||!payload.tag.trim())invalidStudyRequest();
        study.setCardTag(payload.id,payload.tag,false);result=true;break;
      case 'catalog':result=catalog.list(payload||{});break;
      case 'catalogTree':result=catalog.tree(payload||{});break;
      case 'settingGet':{const input=readSettingRead(payload);result=repository.getSetting(input.key);break;}
      case 'settingSet':{const input=readSettingWrite(payload);repository.setSetting(input.key,input.value);break;}
      case 'syncSaveSettings':{
        const input=readSyncSettingsSave(payload);
        repository.transaction(()=>{
          repository.setSetting('syncSettings',input.config);
          repository.setSetting('syncSecret',input.secret);
          repository.setSetting('syncDeviceName',input.name);
        });
        break;
      }
      case 'nodeMetadata':{

        if(!payload||typeof payload.id!=='string'||!payload.patch||typeof payload.patch!=='object'||Array.isArray(payload.patch))throw Error(t('元数据无效。'));
        const patch=payload.patch as Record<string,unknown>;
        if(JSON.stringify(patch).length>8192)throw Error(t('元数据过大。'));
        if(patch.launch!==undefined&&patch.launch!==null){
          const launch=patch.launch as {command?:unknown;args?:unknown;cwd?:unknown};
          if(typeof launch!=='object'||Array.isArray(launch))throw Error(t('启动配置无效。'));
          if(typeof launch.command!=='string'||!launch.command.trim()||launch.command.length>512)throw Error(t('启动命令无效。'));
          if(launch.args!==undefined&&(!Array.isArray(launch.args)||launch.args.length>20||launch.args.some(value=>typeof value!=='string'||value.length>512)))throw Error(t('启动参数无效。'));
          if(launch.cwd!==undefined&&(typeof launch.cwd!=='string'||launch.cwd.length>1024))throw Error(t('工作目录无效。'));
        }
        result=repository.setNodeMetadata(payload.id,patch);break;
      }
      case 'asset':result=repository.getAsset(payload.id);break;
      case 'importAsset':result=importAsset(repository,readImportAsset(payload).path);break;
      case 'preview':result=await imagePreview(repository,payload.id,payload.bound);break;
      case 'configGet':result=study.config();break;
      case 'configSave':{
        if(!studyRecord(payload?.settings)||!studyRecord(payload?.shortcuts))invalidStudyRequest();
        const before=study.config().settings.defaultFolderName;
        result=await study.saveConfig(payload);
        const after=study.config().settings.defaultFolderName;

        if(after&&after!==before){repository.renameDefaultFolder(after);directory.invalidate();await study.hierarchyChanged();}
        break;
      }
      case 'deckConfig':{
        if(!validStudyId(payload?.folderId))invalidStudyRequest();
        result=study.deckConfig(payload.folderId);break;
      }
      case 'deckConfigSave':{
        const {folderId,overrides}=payload??{};
        if(!validStudyId(folderId)||(overrides!==null&&!studyRecord(overrides)))invalidStudyRequest();
        result=await study.saveDeckConfig({folderId,overrides});break;
      }
      case 'folderCounts':result=study.folderCounts();break;
      case 'reviewDeckCounts':result=study.reviewDeckCounts();break;
      case 'nodeStudy':{
        if(!validStudyId(payload?.id))invalidStudyRequest();
        result=study.nodeState(payload.id);break;
      }
      case 'setPriority':{
        const {id,priority,reading}=payload??{};
        if(!validStudyId(id)||(priority!==null&&typeof priority!=='number'))invalidStudyRequest();
        if(reading!==undefined){
          if(!Number.isFinite(reading?.position)||reading.position<0)invalidStudyRequest();
          validateStudySubmission(reading);
        }
        result=study.setPriority(id,priority,reading);break;
      }
      case 'enrollReadingCard':{
        const input=payload as StudyActions['enrollReadingCard']['input'];
        validateStudySubmission(input);
        if(!validStudyId(input.id)||(input.memoryMode!=='preserve'&&input.memoryMode!=='new')||
          (input.useDefaultDeck!==undefined&&input.useDefaultDeck!==true))invalidStudyRequest();
        result=study.enrollReading(input);break;
      }
      case 'undoReadingEnrollment':{
        const {sessionId,previousDeckId}=payload??{};
        if((sessionId!==undefined&&!validStudyId(sessionId))||
          (previousDeckId!==undefined&&(!validStudyId(previousDeckId)||!isReviewDeckId(previousDeckId))))invalidStudyRequest();
        const change=validateStudyChange(payload?.change);
        if(change.before.review?.enabled!==0||change.before.reading.enabled!==1||
          change.after.review?.enabled!==1||change.after.reading.enabled!==0)invalidStudyRequest();
        result=study.undoReadingEnrollment(change,sessionId,previousDeckId);break;
      }
      case 'setStudyEnabled':{
        const {id,enabled,memoryMode}=payload??{};
        if(!validStudyId(id)||typeof enabled!=='boolean'||
          (memoryMode!==undefined&&memoryMode!=='preserve'&&memoryMode!=='new'))invalidStudyRequest();
        result=study.setEnabled(id,enabled,memoryMode);break;
      }
      case 'buryCard':validateStudySubmission(payload);result=study.buryActive(payload);break;
      case 'undoBuryCard':{
        if(!validStudyId(payload?.sessionId))invalidStudyRequest();
        result=study.undoBury(validateStudyChange(payload.change),payload.sessionId);break;
      }
      case 'setCardHold':{
        const {id,hold}=payload??{};
        if(!validStudyId(id)||typeof hold!=='boolean')invalidStudyRequest();
        result=study.setHold(id,hold);break;
      }
      case 'setStudyEnabledBatch':{
        const {ids,enabled}=payload??{};
        if(!Array.isArray(ids)||!ids.every(validStudyId)||typeof enabled!=='boolean')invalidStudyRequest();
        result=study.setEnabledBatch(ids,enabled);break;
      }
      case 'restoreStudyEnabledBatch':{
        const {changes,preserveBurial}=payload??{};
        if(!Array.isArray(changes)||(preserveBurial!==undefined&&typeof preserveBurial!=='boolean'))invalidStudyRequest();
        result=study.restoreEnabledBatch(changes.map(validateStudyChange),preserveBurial);break;
      }
      case 'setPushEnabled':{
        const {id,enabled}=payload??{};
        if(!validStudyId(id)||typeof enabled!=='boolean')invalidStudyRequest();
        result=study.setPushEnabled(id,enabled);break;
      }
      case 'setReadingPosition':{
        if(!validStudyId(payload?.id))invalidStudyRequest();
        result=study.setReadingPosition(payload.id,payload.position);break;
      }
      case 'changeKind':{const input=readKindChange(payload);result=study.changeKind(input.id,input.kind);directory.invalidate();break;}
      case 'cardInfo':result=study.cardInfo(payload);break;
      case 'statistics':{
        const raw=payload||{};
        const query=typeof raw.query==='string'?raw.query.trim():'';
        const filter=query?buildWhere({now:()=>Date.now(),dayStartNow:()=>dayStartMs(Date.now(),study.config().settings.dayStartHour)},{query,kinds:[],statuses:[],conflictIds:[]}):undefined;
        result=study.statistics({...raw,query,filter});break;
      }
      case 'assetUsage':result={...repository.assetUsage(readAssetTrashLimit(payload)),dir:join(repository.dataDir,'assets')};break;
      case 'assetTrashUnused':validateAssetTrashEmpty(payload);result=repository.trashUnusedAssets();break;
      case 'assetTrashList':validateAssetTrashEmpty(payload);result=repository.trashedAssets();break;
      case 'assetRestore':result=repository.restoreAsset(readAssetTrashId(payload));break;
      case 'assetPurge':result=repository.purgeTrashedAsset(readAssetTrashId(payload));break;
      case 'graphData':result=queryGraphData(repository,payload??{});break;

      case 'readingStatistics':{
        const raw=payload||{};
        const query=typeof raw.query==='string'?raw.query.trim():'';
        const filter=query?buildWhere({now:()=>Date.now(),dayStartNow:()=>dayStartMs(Date.now(),study.config().settings.dayStartHour)},{query,kinds:[],statuses:[],conflictIds:[]}):undefined;
        result=study.readingStatistics({...raw,query,filter});break;
      }

      case 'optimizeDeck':result=await optimizeParameters(repository,{
        ...payload,nextDayStartsAt:study.config().settings.dayStartHour,
        timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,
      });break;
      case 'optimizeDeckApply':result=await handleOptimizeDeckApply(repository,study,payload);break;

      case 'optimizeDeckList':result=listOptimizationDecks(repository);break;

      case 'retentionReport':result=retentionReport(repository,payload||{});break;

      case 'simulateWorkload':result=await study.simulateWorkload(payload?.folderId??null);break;
      case 'importAnkiExport':{
        const input=readImportAnkiExport(payload);
        result=importAnkiExport(repository,input.bundle,input.media,true);
        directory.invalidate();await study.hierarchyChanged();break;
      }
      case 'importAnkiSource':{
        const input=readImportSourcePath(payload);
        result=importAnkiSource(repository,input.sourcePath);
        directory.invalidate();await study.hierarchyChanged();break;
      }
      case 'importMarkdownToSystem':{
        const input=readImportSourcePath(payload);
        result=importMarkdownToSystem(repository,input.sourcePath);
        directory.invalidate();await study.hierarchyChanged();break;
      }

      case 'syncIdsAll':{
        const studyChanges=payload?.studyChanges===1;
        const eventReceipts=payload?.eventReceipts===1;
        const discardReceipts=eventReceipts&&payload?.discardReceipts===1;
        if(payload?.digestOnly===true)result=eventIndex.digest(studyChanges,eventReceipts,discardReceipts);
        else result=eventReceipts?eventIndex.listing(studyChanges,discardReceipts):eventIndex.ids(studyChanges);
        break;
      }
      case 'syncOps':result=collectSyncOps(repository,payload?.ids||[]);break;
      case 'syncApplyOps':{
        const applied=applySyncOps(repository,payload?.ops||[]);
        if(applied.zonesChanged){directory.invalidate();await study.hierarchyChanged();}
        else study.invalidate();
        result=applied;
        break;
      }
      case 'syncReplayPending':{

        const replayed=replayPendingSyncOps(repository);
        if(replayed.zonesChanged){directory.invalidate();await study.hierarchyChanged();}
        else study.invalidate();
        result=replayed;break;
      }
      case 'syncSettingsExport':result=repository.exportSyncedSettings(payload?.deviceId?String(payload.deviceId):undefined);break;
      case 'syncSettingsReceive':{
        result=await study.applySyncedSettings(()=>repository.receiveSyncedSettings(
          Array.isArray(payload?.snapshots)?payload.snapshots:[],String(payload?.peer||''),
          payload?.deviceId?String(payload.deviceId):undefined),received=>received.applied.length>0);
        break;
      }
      case 'syncSettingsConflicts':result=repository.listSettingsConflicts();break;
      case 'syncSettingsResolve':{
        const input=readSyncSettingsResolve(payload);
        result=await study.applySyncedSettings(()=>repository.resolveSettingsConflict(
          input.key,input.choice,Date.now(),input.deviceId),()=>true);
        break;
      }
      case 'syncContentList':result=handleSyncContentList(syncDeps(),payload);break;
      case 'syncContentPeerSeq':result=contentJournal().peerSeq(String(payload?.deviceId||''),String(payload?.indexId||''));break;
      case 'syncContentPeerSeqSave':{
        const input=readSyncContentCursor(payload);
        contentJournal().savePeerSeq(input.deviceId,input.indexId,input.seq);
        result=true;break;
      }
      case 'syncContentPrepareFull':result=contentJournal().prepareFullSync();break;
      case 'syncContentAcknowledge':{
        const input=readSyncContentCursor(payload);
        result=contentJournal().acknowledge(input.deviceId,input.indexId,input.seq);break;
      }
      case 'syncPendingCounts':result=handleSyncPendingCounts(syncDeps());break;
      case 'syncContentGc':{
        const garbage=contentJournal().collectGarbage(payload||{});
        result={...garbage,memory:collectMemoryGarbage(repository,Date.now(),
          Number(payload?.olderThanMs)>0?Number(payload.olderThanMs):undefined)};
        break;
      }
      case 'syncContentRead':result=contentJournal().readVersions(payload?.ids);break;
      case 'syncContentMissing':result=contentJournal().missingVersionIds(payload?.ids);break;
      case 'syncContentReceive':contentJournal().receive(payload?.versions);result=true;break;
      case 'syncContentConflicts':result=contentJournal().listConflicts(true);break;
      case 'syncResolveStructure':result=await handleSyncResolveStructure(syncDeps(),payload);break;
      case 'syncChooseContent':result=await handleSyncChooseContent(syncDeps(),payload);break;
      case 'syncDiscardContent':result=await handleSyncDiscardContent(syncDeps(),payload);break;
      case 'syncContentAssetRead':result=contentAssets().read(payload?.id,payload?.offset);break;
      case 'syncContentAssetReceive':result=contentAssets().receive(payload?.id,payload?.chunk);break;
      case 'syncContentAssetAbort':contentAssets().abort(payload?.id);result=true;break;
      case 'syncContentAssetResume':result=contentAssets().resume(payload?.id);break;
      case 'syncContentApply':result=await handleSyncContentApply(syncDeps(),payload);break;

      case 'syncConflictRecords':
        result=storedScheduleConflicts(repository).filter(record=>payload?.includeArchived||!record.archived||syncDecisionDispute(repository,record.detail));break;
      case 'syncRememberConflict':{
        const input=readSyncRememberConflict(payload);
        rememberScheduleConflict(repository,input.detail,input.peer,input.file);result=true;break;
      }
      case 'syncArchiveConflict':{
        const input=readSyncArchiveConflict(payload);
        archiveScheduleConflict(repository,input.file,input.reason);result=true;break;
      }
      case 'syncConflictObsolete':result=isObsoleteConflict(repository,payload?.conflict);break;
      case 'syncConflictResolutions':result=Object.fromEntries((payload?.items||[]).filter((item:any)=>isConflictFile(item.file))
        .map((item:any)=>[item.file,{
          resolution:syncDecisionFor(repository,item.detail)??repository.getSetting(conflictResolutionKey(item.file)),
          dispute:syncDecisionDispute(repository,item.detail),
        }]));break;
      case 'syncResolveConflict':{
        const input=readSyncResolveConflict(payload);
        result=resolveSyncConflict(repository,input.file,input.conflict,input.choice);study.invalidate();break;
      }
      case 'syncDecisions':result=collectSyncDecisions(repository);break;
      case 'syncApplyDecisions':result=applySyncDecisions(repository,payload?.decisions);study.invalidate();break;
      case 'syncLegacyDecisions':result=repository.query("SELECT key,value FROM settings WHERE key GLOB 'syncResolution:*'").all()
        .map(row=>({file:String(row.key).slice('syncResolution:'.length),choice:JSON.parse(String(row.value)).choice}));break;
      case 'reviewStart':result=handleReviewStart(study,payload);break;
      case 'reviewStop':result=handleReviewStop(study,payload);break;
      case 'reviewRefresh':result=handleReviewRefresh(study,payload);break;
      case 'reviewFocus':result=handleReviewFocus(study,payload);break;
      case 'pauseCard':validateStudySubmission(payload);result=study.pauseActive(payload);break;
      case 'undoPauseCard':result=handleUndoPauseCard(study,payload);break;
      case 'reviewGrade':result=handleReviewGrade(study,payload);break;
      case 'reviewAgainDependents':validateStudySubmission(payload);result=study.againDependents(payload);break;
      case 'recordForgotten':{
        if(!validStudyId(payload?.id))invalidStudyRequest();
        result=study.recordForgotten(payload.id);break;
      }
      case 'resetMemory':{
        if(!validStudyId(payload?.id))invalidStudyRequest();
        result=study.resetMemory(payload.id);break;
      }
      case 'clearMemoryHistory':{
        if(!validStudyId(payload?.id))invalidStudyRequest();
        result=study.clearMemoryHistory(payload.id);break;
      }
      case 'reviewUndo':result=handleReviewUndo(study,payload);break;

      case 'readingUnqueue':{
        if(!validStudyId(payload?.id))invalidStudyRequest();
        result=study.unqueue(payload.id);break;
      }
      case 'trashList':result=repository.trashList(Number(payload?.limit)||200);break;
      case 'trashRestore':result=repository.trashRestore(readTrashId(payload));directory.invalidate();await study.hierarchyChanged();break;
      case 'trashPurge':repository.trashPurge(readTrashId(payload));result=true;study.invalidate();break;
      case 'trashCleanup':result=repository.trashCleanup(Date.now(),readRetentionDays(payload)??study.config().settings.trashRetentionDays);study.invalidate();break;
      case 'close':if(!closed){closed=true;if(ftsFlushTimer){clearTimeout(ftsFlushTimer);ftsFlushTimer=null;}assets?.close();repository.close();}result=true;break;
      default:throw Error(t('无效的数据操作。'));
    }
    port.postMessage({id,result});
  }catch(error){port.postMessage({id,error:error instanceof Error?t(error.message):String(error)});}
}
