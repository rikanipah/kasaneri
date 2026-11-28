import {parentPort,workerData} from 'node:worker_threads';
import { DEFAULT_LOCALE, parseLocale, setLocale, t } from '../core/i18n';
import { splitTags } from '../core/tags';
import {join} from 'node:path';
import {Repository} from './database';
import {StudyService} from '../study/study';
import {CardCatalog} from '../catalog';
import {CardRelations} from './card-relations';
import {DirectoryProjection} from '../folders/directory';
import {importAsset,importVault} from './import-vault';
import {seedDefaultLibrary} from './seed-library';
import {existsSync} from 'node:fs';
import {imagePreview} from './image-preview';
import {saveImageOcclusion,undoImageOcclusion} from './image-occlusion';
import {MIN_OPTIMIZATION_REVIEWS,optimizeParameters,retentionReport} from '../study/optimizer';
import {importAnkiExport} from './import-anki';
import {applySyncOps,collectSyncIds,collectSyncOps,replayPendingSyncOps} from '../sync/engine';
import {ContentJournal} from '../sync/content-journal';
import {ContentAssets} from '../sync/content-assets';
import {applySyncDecisions,collectSyncDecisions,conflictResolutionKey,isConflictFile,isObsoleteConflict,resolveSyncConflict,syncDecisionFor,syncDecisionDispute} from '../sync/resolve-conflict';
const port=parentPort!;
setLocale(parseLocale(workerData.locale)??DEFAULT_LOCALE);
let repository:Repository,study:StudyService,catalog:CardCatalog,directory:DirectoryProjection,relations:CardRelations;
let journal:ContentJournal|undefined;
let assets:ContentAssets|undefined;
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
  seedDefaultLibrary(repository,id=>study.register(id));
  relations=new CardRelations(repository);port.postMessage({ready:true,info:repository.info()});
})();
void ready.catch(error=>port.postMessage({fatal:error instanceof Error?error.message:String(error)}));
port.on('message',async({id,action,payload})=>{
  try{
    await ready;let result:unknown;
    switch(action){
      case 'info':result=repository.info();break;
      case 'children':result=directory.children(payload||{});break;
      case 'directoryBranches':result=directory.branches(payload?.types);break;
      case 'directoryPath':result=directory.path(payload.id,payload.types);break;
      case 'folders':result=repository.folders();break;
      case 'get':result=repository.getNode(payload.id);break;
      case 'openCard':{
        const openId=String(payload?.id||'');
        const opened=repository.getNodeForEditor(openId);
        if(opened&&payload?.light===true){result={note:opened,anchors:[],highlights:null,cardSplit:null,flags:null};break;}
        result=opened?{
          note:opened,
          anchors:repository.anchors(openId),
          highlights:repository.getSetting('highlights:'+openId)??null,
          cardSplit:repository.getSetting('cardSplit:'+openId)??null,
          flags:study.nodeState(openId),
        }:null;
        break;
      }
      case 'path':result=repository.path(payload.id);break;
      case 'anchors':result=repository.anchors(payload.id);break;
      case 'setAnchor':result=repository.setAnchor({id:String(payload?.id||''),from:Number(payload?.from)||0,to:Number(payload?.to)||0,sourceId:payload?.sourceId,sourceRevision:payload?.sourceRevision});break;
      case 'setDirectedHighlight':result=repository.setDirectedHighlight({
        sourceId:String(payload?.sourceId||''),targetId:String(payload?.targetId||''),
        from:Number(payload?.from)||0,to:Number(payload?.to)||0,
        section:payload?.section==='answer'?'answer':'question',revision:Number(payload?.revision)||0,
      });break;
      case 'removeHighlight':result=repository.removeHighlight({id:String(payload?.id||''),sourceId:payload?.sourceId?String(payload.sourceId):undefined});break;
      case 'pasteHighlight':
      case 'undoHighlightPaste':
        result=action==='pasteHighlight'?repository.pasteHighlight(payload):repository.undoHighlightPaste(payload);
        study.register(payload.targetId);
        directory.invalidate();
        await study.hierarchyChanged();
        break;
      case 'save':result=repository.save(payload);study.register(payload.id);study.invalidate();break;
      case 'saveImageOcclusion':
        result=saveImageOcclusion(repository,payload,id=>study.register(id));directory.invalidate();study.invalidate();break;
      case 'undoImageOcclusion':
        undoImageOcclusion(repository,payload);directory.invalidate();study.invalidate();break;
      case 'create':
      case 'createMemoryChild':{
        const created=action==='create'?repository.create(payload):relations.createChild(payload.id,payload.title,payload.kind);
        study.register(created.node.id);
        repository.setSetting('studySeededV3',true);directory.invalidate();if(created.node.kind==='folder')await study.hierarchyChanged();result=created;break;
      }
      case 'cardRelations':result=relations.list(payload.id);break;
      case 'memoryTree':result=relations.tree(payload.id);break;
      case 'searchRelatedCards':result=relations.search(payload.id,payload.query);break;
      case 'searchPrerequisites':result=relations.search(payload.id,payload.query,true);break;
      case 'setPrerequisite':result=study.setPrerequisite(payload);break;
      case 'addRelatedCard':result=relations.addRelated(payload.id,payload.targetId);break;
      case 'addMemoryChild':result=relations.addMemoryChild(payload.id,payload.targetId,payload.requirePrerequisite===true);if(result)study.invalidate();break;
      case 'removeAllCardRelations':result=relations.removeAll(payload.id);if(result)study.invalidate();break;
      case 'removeCardRelation':
        result=relations.remove(payload.id,payload.relation);
        if(result&&payload.relation.kind==='memory')study.invalidate();
        break;
      case 'rename':result=repository.rename(payload.id,payload.title);break;
      case 'move':result=repository.move(payload.id,payload.parentId);directory.invalidate();await study.hierarchyChanged();break;
      case 'restoreMove':result=repository.move(payload.id,payload.parentId,{expectedParentId:payload.expectedParentId});directory.invalidate();await study.hierarchyChanged();break;
      case 'moveCards':{
        const selection=new Set<string>(payload.ids);
        result=repository.transaction(()=>{
          const moved=[...selection].flatMap(id=>{
            const node=repository.getNode(id);
            if(!node||node.kind==='folder'&&payload.includeFolders!==true)throw Error(t('选择中有不存在的卡片。'));
            if(repository.path(id).some(parent=>parent.id!==id&&selection.has(parent.id)))return [];
            if(node.parentId===payload.parentId&&!payload.peerId)return [];
            return [{id,parentId:node.parentId}];
          });
          for(const node of moved){
            repository.move(node.id,payload.parentId,undefined,payload.peerId,payload.allowCardParent===true);
          }
          const order=payload.peerId&&moved.length
            ?repository.placeSiblings(payload.parentId,moved.map(node=>node.id),payload.peerId,payload.afterPeer===true):[];
          return {moved,order};
        });
        directory.invalidate();await study.hierarchyChanged();break;
      }
      case 'restoreMovedCards':
        repository.transaction(()=>{
          const order=payload.order??[];
          for(const {id,after} of order){
            const row=repository.query('SELECT parent_id,position FROM nodes WHERE id=? AND deleted_at IS NULL').get(id);
            if(!row||row.parent_id!==payload.expectedParentId||row.position!==after)
              throw Error(t('卡片位置已变化，无法撤销这次移动。'));
          }
          for(const {id,parentId} of payload.previous)repository.move(id,parentId,{expectedParentId:payload.expectedParentId});
          for(const {id,before} of order)repository.query('UPDATE nodes SET position=? WHERE id=?').run(before,id);
        });
        directory.invalidate();await study.hierarchyChanged();break;
      case 'remove':result=repository.remove(payload.id,payload.mode==='single'?'single':'branch');directory.invalidate();await study.hierarchyChanged();break;
      case 'undoCreation':{
        const isFolder=repository.getNode(payload.id)?.kind==='folder';
        result=repository.undoCreation(payload.id);
        directory.invalidate();
        if(isFolder)await study.hierarchyChanged();else study.invalidate();
        break;
      }
      case 'search':result=repository.search(payload.query);break;
      case 'cardTags':result=repository.query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag').all(String(payload.id)).map(row=>String(row.tag));break;
      case 'leechCount':result=study.leechLapses(String(payload.id));break;
      case 'addCardTag':{
        const tags=splitTags(String(payload.tag||''));
        for(const tag of tags)study.setCardTag(String(payload.id),tag,true);
        result=tags.length;break;
      }
      case 'removeCardTag':study.setCardTag(String(payload.id),String(payload.tag),false);result=true;break;
      case 'catalog':result=catalog.list(payload||{});break;
      case 'settingGet':result=repository.getSetting(payload.key);break;
      case 'settingSet':result=repository.setSetting(payload.key,payload.value);break;
      case 'syncSaveSettings':{
        repository.transaction(()=>{
          repository.setSetting('syncSettings',payload.config);
          repository.setSetting('syncSecret',payload.secret);
          repository.setSetting('syncDeviceName',payload.name);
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
      case 'importAsset':result=importAsset(repository,payload.path);break;
      case 'preview':result=await imagePreview(repository,payload.id,payload.bound);break;
      case 'configGet':result=study.config();break;
      case 'configSave':{
        const before=study.config().settings.defaultFolderName;
        result=await study.saveConfig(payload);
        const after=study.config().settings.defaultFolderName;
        if(after&&after!==before){repository.renameDefaultFolder(after);directory.invalidate();}
        break;
      }
      case 'deckConfig':result=study.deckConfig(payload.folderId);break;
      case 'deckConfigSave':result=await study.saveDeckConfig(payload);break;
      case 'folderCounts':result=study.folderCounts();break;
      case 'nodeStudy':result=study.nodeState(payload.id);break;
      case 'setPriority':result=study.setPriority(payload.id,payload.priority,payload.reading);break;
      case 'setStudyEnabled':result=study.setEnabled(payload.id,payload.enabled);break;
      case 'buryCard':result=study.buryActive(payload);break;
      case 'undoBuryCard':result=study.undoBury(payload.change,payload.sessionId);break;
      case 'setCardHold':result=study.setHold(payload.id,!!payload.hold);break;
      case 'setStudyEnabledBatch':result=study.setEnabledBatch(payload.ids,payload.enabled);break;
      case 'restoreStudyEnabledBatch':result=study.restoreEnabledBatch(payload.changes);break;
      case 'setPushEnabled':result=study.setPushEnabled(payload.id,payload.enabled);break;
      case 'setReadingPosition':result=study.setReadingPosition(payload.id,payload.position);break;
      case 'changeKind':result=study.changeKind(payload.id,payload.kind);directory.invalidate();break;
      case 'cardInfo':result=study.cardInfo(payload);break;
      case 'statistics':result=study.statistics(payload||{});break;
      case 'assetUsage':result={...repository.assetUsage(payload?.limit),dir:join(repository.dataDir,'assets')};break;
      case 'assetTrashUnused':result=repository.trashUnusedAssets();break;
      case 'assetTrashList':result=repository.trashedAssets();break;
      case 'assetRestore':result=repository.restoreAsset(payload.id);break;
      case 'assetPurge':result=repository.purgeTrashedAsset(payload.id);break;

      case 'readingStatistics':result=study.readingStatistics(payload||{});break;
      case 'optimizeDeck':result=await optimizeParameters(repository,payload);break;
      case 'optimizeDeckApply':{
        const folderId=String(payload?.folderId||'');
        const {effective}=study.deckConfig(folderId);
        const trained=await optimizeParameters(repository,{
          folderId,includeDescendants:false,modelVersion:effective.fsrsVersion,
          enableShortTerm:effective.enableShortTerm,currentWeights:effective.fsrsWeights,
        });
        const latest=study.deckConfig(folderId);
        if(latest.effective.fsrsVersion!==effective.fsrsVersion||
            latest.effective.enableShortTerm!==effective.enableShortTerm||
            JSON.stringify(latest.effective.fsrsWeights)!==JSON.stringify(effective.fsrsWeights)){
          throw Error(t('训练期间牌组的 FSRS 设置已更新，请重新优化。'));
        }
        await study.saveDeckConfig({folderId,overrides:{...latest.overrides,
          fsrsVersion:effective.fsrsVersion,fsrsWeights:trained.weights}});
        result=trained;break;
      }
      case 'optimizeDeckList':{
        const rows=repository.query(`SELECT n.folder_id AS folderId,count(*) AS count FROM review_log l JOIN nodes n ON n.id=l.node_id
          WHERE l.undone_at IS NULL AND n.deleted_at IS NULL AND n.folder_id IS NOT NULL
          GROUP BY n.folder_id HAVING count(*)>=? ORDER BY count DESC`).all(MIN_OPTIMIZATION_REVIEWS) as Array<Record<string,any>>;
        result=rows.map(row=>{const folder=repository.getNode(String(row.folderId));return {folderId:String(row.folderId),title:folder?folder.title:String(row.folderId),count:Number(row.count)};});
        break;
      }
      case 'retentionReport':result=retentionReport(repository,payload||{});break;
      case 'simulateWorkload':result=await study.simulateWorkload(payload?.folderId??null);break;
      case 'importAnkiExport':
        result=importAnkiExport(repository,payload.bundle,payload.media,true);
        directory.invalidate();await study.hierarchyChanged();break;
      case 'syncIdsAll':result=collectSyncIds(repository,payload?.studyChanges===1);break;
      case 'syncOps':result=collectSyncOps(repository,payload?.ids||[]);break;
      case 'syncApplyOps':result=applySyncOps(repository,payload?.ops||[]);study.invalidate();break;
      case 'syncReplayPending':result=replayPendingSyncOps(repository);study.invalidate();break;
      case 'syncSettingsExport':result=repository.exportSyncedSettings(payload?.deviceId?String(payload.deviceId):undefined);break;
      case 'syncSettingsReceive':{
        const res=repository.receiveSyncedSettings(Array.isArray(payload?.snapshots)?payload.snapshots:[],String(payload?.peer||''),payload?.deviceId?String(payload.deviceId):undefined);
        if(res.applied.length)await study.reloadSettings(true);
        result=res;break;
      }
      case 'syncSettingsConflicts':result=repository.listSettingsConflicts();break;
      case 'syncSettingsResolve':{
        const resolved=repository.resolveSettingsConflict(String(payload?.key||''),payload?.choice==='remote'?'remote':'local',Date.now(),payload?.deviceId?String(payload.deviceId):undefined);
        await study.reloadSettings(true);
        result=resolved;break;
      }
      case 'syncContentList':{
        const content=contentJournal();
        const since=payload?.since;
        if(since!==undefined){
          if(!Number.isSafeInteger(since)||since<0)throw Error(t('卡片版本分页参数无效。'));
          if(since===0)content.enqueueUntracked();
          while(repository.query('SELECT 1 FROM sync_content_dirty LIMIT 1').get())content.captureDirty();
          result={...content.listSince(since),indexId:content.indexId()};
          break;
        }
        const after=payload?.after??null;
        if(after===null){
          content.enqueueUntracked();
          while(repository.query('SELECT 1 FROM sync_content_dirty LIMIT 1').get())content.captureDirty();
        }
        result=content.listVersionIds(after);break;
      }
      case 'syncContentPeerSeq':result=contentJournal().peerSeq(String(payload?.deviceId||''),String(payload?.indexId||''));break;
      case 'syncContentPeerSeqSave':{
        contentJournal().savePeerSeq(String(payload?.deviceId||''),String(payload?.indexId||''),Number(payload?.seq));
        result=true;break;
      }
      case 'syncContentPrepareFull':result=contentJournal().prepareFullSync();break;
      case 'syncContentGc':result=contentJournal().collectGarbage(payload||{});break;
      case 'syncContentRead':result=contentJournal().readVersions(payload?.ids);break;
      case 'syncContentMissing':result=contentJournal().missingVersionIds(payload?.ids);break;
      case 'syncContentReceive':contentJournal().receive(payload?.versions);result=true;break;
      case 'syncContentConflicts':result=contentJournal().listConflicts();break;
      case 'syncChooseContent':{
        const {nodeId,heads,selected}=payload;
        const journal=contentJournal();
        journal.choose(nodeId,heads,selected);
        const outcome=journal.apply(nodeId);
        if(outcome.status==='applied'){
          directory.invalidate();await study.hierarchyChanged();study.register(nodeId);
        }
        result=outcome;break;
      }
      case 'syncDiscardContent':{
        const journal=contentJournal();
        const outcome=journal.discard(String(payload?.nodeId||''));
        if(outcome.status==='applied'){directory.invalidate();await study.hierarchyChanged();}
        result=outcome;break;
      }
      case 'syncContentAssetRead':result=contentAssets().read(payload?.id,payload?.offset);break;
      case 'syncContentAssetReceive':result=contentAssets().receive(payload?.id,payload?.chunk);break;
      case 'syncContentAssetAbort':contentAssets().abort(payload?.id);result=true;break;
      case 'syncContentAssetResume':result=contentAssets().resume(payload?.id);break;
      case 'syncContentApply':{
        const outcomes=contentJournal().applyPending(new Set<string>(payload?.protectedIds??[]));
        const applied=outcomes.filter(item=>item.result.status==='applied');
        if(applied.length){
          directory.invalidate();await study.hierarchyChanged();
          for(const item of applied)study.register(item.nodeId);
        }
        const missingAssets=new Set<string>();
        const editingIds:string[]=[];
        for(const {nodeId,result:outcome} of outcomes){
          if(outcome.status==='pending'&&outcome.reason==='attachment')for(const id of outcome.ids)missingAssets.add(id);
          if(outcome.status==='pending'&&outcome.reason==='editing')editingIds.push(nodeId);
        }
        const waiting=outcomes.filter(item=>item.result.status==='pending').slice(0,200).map(item=>{
          const outcome=item.result as {reason?:string;ids?:string[]};
          const node=repository.getNode(item.nodeId,true) as {title?:string}|null;
          return {nodeId:item.nodeId,reason:String(outcome.reason||''),ids:outcome.ids??[],title:String(node?.title||'')};
        });
        result={applied:applied.length,merged:applied.filter(item=>item.result.status==='applied'&&item.result.merged).length,
          conflicts:outcomes.filter(item=>item.result.status==='conflict').length,
          pending:outcomes.filter(item=>item.result.status==='pending').length,missingAssets:[...missingAssets],editingIds,waiting};
        break;
      }
      case 'syncConflictObsolete':result=isObsoleteConflict(repository,payload?.conflict);break;
      case 'syncConflictResolutions':result=Object.fromEntries((payload?.items||[]).filter((item:any)=>isConflictFile(item.file))
        .map((item:any)=>[item.file,{
          resolution:syncDecisionFor(repository,item.detail)??repository.getSetting(conflictResolutionKey(item.file)),
          dispute:syncDecisionDispute(repository,item.detail),
        }]));break;
      case 'syncResolveConflict':result=resolveSyncConflict(repository,payload.file,payload.conflict,payload.choice);study.invalidate();break;
      case 'syncDecisions':result=collectSyncDecisions(repository);break;
      case 'syncApplyDecisions':result=applySyncDecisions(repository,payload?.decisions);study.invalidate();break;
      case 'syncLegacyDecisions':result=repository.query("SELECT key,value FROM settings WHERE key GLOB 'syncResolution:*'").all()
        .map(row=>({file:String(row.key).slice('syncResolution:'.length),choice:JSON.parse(String(row.value)).choice}));break;
      case 'reviewStart':
        result=payload?.folderId==null?study.start(null,payload?.mode):study.startDeck(payload.folderId,payload?.mode==='reading'?'reading':'cards');break;
      case 'reviewStop':result=study.stop();break;
      case 'reviewRefresh':result=study.refresh();break;
      case 'reviewFocus':result=study.focus(payload.id);break;
      case 'pauseCard':result=study.pauseActive(payload);break;
      case 'undoPauseCard':result=study.undoPause(payload.change);break;
      case 'reviewGrade':result=study.grade(payload);break;
      case 'reviewAgainDependents':result=study.againDependents(payload);break;
      case 'recordForgotten':result=study.recordForgotten(payload.id);break;
      case 'resetMemory':result=study.resetMemory(payload.id);break;
      case 'clearMemoryHistory':result=study.clearMemoryHistory(payload.id);break;
      case 'reviewUndo':result=payload?.eventId?study.undo(payload.eventId):study.undo();break;
      case 'readingUnqueue':result=study.unqueue(String(payload?.id));break;
      case 'trashList':result=repository.trashList(Number(payload?.limit)||200);break;
      case 'trashRestore':result=repository.trashRestore(String(payload?.id));directory.invalidate();await study.hierarchyChanged();break;
      case 'trashPurge':repository.trashPurge(String(payload?.id));result=true;study.invalidate();break;
      case 'trashCleanup':result=repository.trashCleanup(Number(payload?.now)||Date.now(),Number(payload?.retentionDays)||Number((study.config().settings as any).trashRetentionDays)||30);study.invalidate();break;
      case 'close':assets?.close();repository.close();result=true;break;
      default:throw Error(t('无效的数据操作。'));
    }
    port.postMessage({id,result});
  }catch(error){port.postMessage({id,error:error instanceof Error?t(error.message):String(error)});}
});
