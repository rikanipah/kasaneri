import {eventBucketDigests,eventBucketDifference,eventIndexDifference,type EventIndexListing} from './event-index';
import {scheduleConflictFile,type StoredScheduleConflict} from './conflict-store';
import {parseBuildIdentity,type BuildIdentity} from '../core/build-identity';
import { t } from '../core/i18n';
import type { IpcMain, WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, appendFile, rename, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { localAddresses, normalizePeers, syncPeerPost, type SyncPeer } from './peers';
import { fetchCauseDetail, syncErrorMessage } from './error-message';
import { createSyncRequestVerifier, SYNC_CLOCK_TOLERANCE_MS } from './request-auth';
import { isConflictFile,isStudyDecision } from './resolve-conflict';
import { createSyncHttpServer } from './server';
import { pullContentVersions } from './content-transport';
import { createLanDiscovery, LAN_ANNOUNCE_TTL_MS, type LanDiscovery } from './lan-discovery';
import { createChangePush, isLocalChangeAction } from './local-changes';
import { firstReachable } from './address-race';
import { failureKind, type SyncFailureKind } from './failure-kind';
import { isVersionId } from './content-versions';
import type { SyncConflictItem } from '../core/model';
import type { SettingsConflict, SettingsReceiveResult, SettingsSnapshot } from '../settings/sync';

type SyncDependencies = {
  contentSync?:boolean;
  call:<T=any>(action:string, payload?:unknown)=>Promise<T>;
  waitForDatabase:()=>Promise<void>;
  isDatabaseRunning:()=>boolean;
  isMainWindow:(sender:WebContents)=>boolean;
  isOurWindow?:(sender:WebContents)=>boolean;
  isEditingElsewhere:(sender:WebContents,nodeId:string)=>boolean;
  dataDir:string;
  stateDir:string;
  getVersion:()=>string;
  getBuild?:()=>BuildIdentity|null;
  writeLog:(scope:string, detail:unknown)=>void;
};

const syncDefault={enabled:true,startEnabled:true,port:38641,peers:[] as SyncPeer[]};

export function createSyncService({
  contentSync, call, waitForDatabase, isDatabaseRunning, isMainWindow, isOurWindow, isEditingElsewhere, dataDir, stateDir, getVersion, getBuild, writeLog,
}:SyncDependencies){
  const canHandleConflicts=(sender:WebContents)=>isMainWindow(sender)||Boolean(isOurWindow?.(sender));
  let syncDeviceName=hostname();
  let syncConfig={...syncDefault};let syncPassphrase='';let syncServer:ReturnType<typeof createSyncHttpServer>|null=null;
  const lastOkFile=join(stateDir,'sync-last-ok.json');
  const loadLastOk=()=>{try{const raw=JSON.parse(readFileSync(lastOkFile,'utf8')) as {at?:number};return Number(raw?.at)||0;}catch{return 0;}};
  const saveLastOk=(at:number)=>{try{writeFileSync(lastOkFile,JSON.stringify({at}),'utf8');}catch{}};

  let syncStatus:any={at:0,pulled:0,pushed:0,error:'',running:false,connected:false,lastOk:loadLastOk(),lastCheck:0,okPeers:0,failedPeers:0,activePeer:'',peers:[] as any[],logs:[] as any[],pendingItems:[] as any[],version:getVersion(),build:getBuild?.(),peerBuilds:{},peerVersions:{} as Record<string,string>};
  let lastLogSignature='';
  let lastFailureSignature='';
  let lastHeartbeatDay='';
  const reportedPeerVersions=new Map<string,string>();
  function pushSyncLog(entry:any){syncStatus.logs.unshift(entry);if(syncStatus.logs.length>30)syncStatus.logs.length=30;}
  const syncDeviceId=(()=>{const file=join(stateDir,'sync-device-id');try{if(existsSync(file))return readFileSync(file,'utf8').trim();}catch{}const id=randomUUID();try{writeFileSync(file,id,'utf8');}catch{}return id;})();
  let lanDiscovery:LanDiscovery|undefined;
  const deviceIdByName=new Map<string,string>();
  const announcedDevices=new Set<string>();
  const verify=createSyncRequestVerifier(join(stateDir,'sync-requests.sqlite'));
  const nudgeAddresses=new Set<string>();
  let lastOkAddresses:string[]=[];

  async function startSyncServer(){
    if(syncServer){syncServer.close();syncServer=null;}
    if(!syncConfig.enabled)return;
    syncServer=createSyncHttpServer({
      contentSync,passphrase:()=>syncPassphrase,verify,waitForDatabase,call,getVersion,getBuild,deviceId:syncDeviceId,
      promoteLegacyDecisions,writeConflicts,
      requestSync:()=>scheduleSync(),
      onError:error=>{syncStatus.error=error instanceof Error?error.message:String(error);},
    });
    syncServer.listen({port:syncConfig.port,host:syncPassphrase?undefined:'127.0.0.1'});
  }

  const conflictsDir=join(dataDir,'conflicts');
  async function writeConflicts(list:any[],peer:string){
    try{
      await mkdir(conflictsDir,{recursive:true});
      for(const item of list){
        const name=scheduleConflictFile(item);
        await call('syncRememberConflict',{file:name,detail:item,peer});
        const file=join(conflictsDir,name);
        const payload={at:item.opAt,peer,...item};
        await writeFile(file,JSON.stringify(payload,null,2),'utf8');
      }
      syncStatus.conflicts=countConflicts();
    }catch{}
  }
  function countConflicts(){try{return readdirSync(conflictsDir).filter((name:string)=>name.endsWith('.json')).length;}catch{return 0;}}
  const contentHistoryFile=join(conflictsDir,'content-history.jsonl');
  async function appendContentHistory(entry:Record<string,unknown>){
    try{
      await mkdir(conflictsDir,{recursive:true});
      await appendFile(contentHistoryFile,JSON.stringify(entry)+'\n','utf8');
    }catch{}
  }
  function readContentHistory(limit=100):Array<{at:number;nodeId:string;choice:string;versionId:string;title:string}>{
    try{
      return readFileSync(contentHistoryFile,'utf8').trim().split('\n').filter(Boolean).slice(-limit)
        .map(line=>{try{return JSON.parse(line);}catch{return null;}})
        .filter(Boolean).map((item:any)=>({at:Number(item.at)||0,nodeId:String(item.nodeId||''),
          choice:String(item.choice||''),versionId:String(item.versionId||''),title:String(item.title||'')}))
        .sort((a,b)=>b.at-a.at);
    }catch{return [];}
  }
  async function archiveConflict(name:string,reason:string){
    try{
      if(!isConflictFile(name))return;
      const from=join(conflictsDir,name);
      if(!existsSync(from)){await call('syncArchiveConflict',{file:name,reason});return;}
      const to=join(conflictsDir,'resolved');
      await mkdir(to,{recursive:true});
      await rename(from,join(to,name));
      await call('syncArchiveConflict',{file:name,reason});
      writeLog(t('冲突记录已归档'),{file:name,reason});
    }catch{}
  }
  let promotion:Promise<void>|undefined;
  function promoteLegacyDecisions(){
    return promotion??=(async()=>{
      const items=await call('syncLegacyDecisions');
      for(const {file,choice} of items){
        if(!isConflictFile(file))continue;
        if(!existsSync(join(conflictsDir,file)))continue;
        try{
          const conflict=await readScheduleConflict(file);
          await call('syncResolveConflict',{file,choice,conflict});
        }catch(error){writeLog(t('同步历史选择'),error);}
      }
    })().catch(error=>{promotion=undefined;throw error;});
  }
  async function readScheduleConflict(file:string){
    const records=await call<StoredScheduleConflict[]>('syncConflictRecords',{includeArchived:true});
    const record=records.find(item=>item.file===file);
    return record?.detail??JSON.parse(readFileSync(join(conflictsDir,file),'utf8'));
  }
  async function listScheduleConflicts():Promise<SyncConflictItem[]>{
    try{
      let names:string[]=[];
      try{await mkdir(conflictsDir,{recursive:true});names=readdirSync(conflictsDir).filter((name:string)=>name.endsWith('.json')).sort().reverse();}
      catch{}
      const rawFiles=names.map((name:string)=>{
        let info:any={};
        try{info=JSON.parse(readFileSync(join(conflictsDir,name),'utf8'));}catch{}
        return {kind:'schedule' as const,file:name,at:Number(info.at||0),nodeId:String(info.nodeId||''),peer:String(info.peer||''),detail:info,
          selectable:isConflictFile(name)&&!!info.local&&!!info.incoming};
      });
      for(const item of rawFiles)if(item.nodeId&&isConflictFile(item.file))
        await call('syncRememberConflict',{file:item.file,detail:item.detail,peer:item.peer});
      const persisted=await call<StoredScheduleConflict[]>('syncConflictRecords');
      const byFile=new Map(rawFiles.map(item=>[item.file,item]));
      for(const record of persisted)byFile.set(record.file,{kind:'schedule',file:record.file,at:record.at,
        nodeId:record.detail.nodeId,peer:record.peer,detail:record.detail,selectable:!!record.detail.local&&!!record.detail.incoming});
      const raw=[...byFile.values()].sort((a,b)=>b.at-a.at||b.file.localeCompare(a.file));
      const resolutions=await call('syncConflictResolutions',{items:raw.map(({file,detail})=>({file,detail}))});
      const items:SyncConflictItem[]=[];
      for(const item of raw){
        if(!item.nodeId){await archiveConflict(item.file,'缺少卡片编号');continue;}
        const resolved=resolutions[item.file];
        if(resolved?.resolution&&!resolved.dispute){await archiveConflict(item.file,'已经选择过');continue;}
        if(resolved?.dispute){items.push({...item,...resolved});continue;}
        if(!resolved?.resolution&&await call('syncConflictObsolete',{conflict:item.detail}).catch(()=>false)){
          await archiveConflict(item.file,'卡片在那之后又更新，两侧排程都已过期');
          continue;
        }
        items.push({...item,...resolved});
      }
      syncStatus.conflicts=items.length;
      return items;
    }catch{return [];}
  }

  async function syncWithPeer(base:string,signal:AbortSignal,onConnect:()=>void){
    const startedAt=Date.now();let pulled=0,pushed=0;
    let contentSummary='',settingsSummary='',contentError:Error|undefined;
    const send=syncPeerPost(base,syncPassphrase);
    const post=(path:string,body:unknown,deadline=AbortSignal.timeout(path==='/sync/ping'?10000:45000))=>
      send(path,body,AbortSignal.any([signal,deadline]));
    const ping=await post('/sync/ping',{});
    signal.throwIfAborted();
    onConnect();
    const peerVersion=String(ping.version||'');
    const peerBuild=parseBuildIdentity(ping.build);
    if(peerBuild)syncStatus.peerBuilds[base]=peerBuild;else delete syncStatus.peerBuilds[base];
    if(peerVersion){syncStatus.version=getVersion();syncStatus.peerVersions={...syncStatus.peerVersions,[base]:peerVersion};}
    if(ping.nudge===1)nudgeAddresses.add(base);else nudgeAddresses.delete(base);
    if(peerVersion&&peerVersion!==getVersion()&&reportedPeerVersions.get(base)!==peerVersion){
      reportedPeerVersions.set(base,peerVersion);
      writeLog(t('对端版本不一致'),JSON.stringify({peer:base,peerVersion,local:getVersion()}));
    }
    const peerNow=Number(ping.now);
    if(Number.isFinite(peerNow)){
      const skew=peerNow-Date.now();
      if(Math.abs(skew)>SYNC_CLOCK_TOLERANCE_MS){
        const seconds=Math.round(Math.abs(skew)/1000);
        const direction=skew>0
          ?t('本机时钟比 {0} 慢 {1} 秒',base,seconds)
          :t('本机时钟比 {0} 快 {1} 秒',base,seconds);
        throw Error(direction+t('，已超过 {0} 分钟的同步容差，本轮同步已暂停：请在两台机器上开启自动校时（Windows：设置 → 时间和语言 → 自动设置时间；Linux：sudo timedatectl set-ntp true）。',Math.round(SYNC_CLOCK_TOLERANCE_MS/60000)));
      }
    }
    if(contentSync&&syncPassphrase&&ping.contentVersions===1&&ping.contentAnchorRanges!==1){
      if(reportedPeerVersions.get(base)!==peerVersion+'!anchorRanges'){
        reportedPeerVersions.set(base,peerVersion+'!anchorRanges');
        writeLog(t('对端版本不一致'),JSON.stringify({peer:base,peerVersion,local:getVersion(),missing:'contentAnchorRanges'}));
      }
    }
    if(contentSync&&syncPassphrase&&ping.contentVersions===1&&ping.contentAnchorRanges===1){
      try{
        const pull=()=>pullContentVersions(post,(action,payload)=>{
          signal.throwIfAborted();
          return call(action,payload);
        },ping.contentAssets===1,ping.contentSeq===1?String(ping.deviceId||''):undefined,ping.contentAck===1?syncDeviceId:undefined);
        let content;
        try{
          content=await pull();
        }catch(error){
          if(!isTransientSyncError(error))throw error;
          await new Promise(resolve=>setTimeout(resolve,1500));
          signal.throwIfAborted();
          content=await pull();
        }
        syncStatus.pendingItems=content.waiting??[];
        if(content.received||content.applied||content.merged||content.conflicts||content.pending||content.attachments){
          contentSummary=t(' · 内容接收 {0} / 写入 {1} / 附件 {2} / 冲突 {3} / 待处理 {4}',content.received,content.applied,content.attachments,content.conflicts,content.pending)
            +(content.merged?t(' / 自动合并 {0}',content.merged):'');
          writeLog(t('卡片内容同步'),JSON.stringify({peer:base,...content}));
        }
      }catch(error){
        signal.throwIfAborted();
        contentError=Object.assign(Error(t('卡片内容同步失败 · {0}',syncErrorMessage(error)),{cause:error}),{syncStage:'content'});
        writeLog(t('卡片内容同步失败 {0}',base),fetchCauseDetail(error)||error);
      }
    }
    signal.throwIfAborted();
    const replayed=await call('syncReplayPending');
    syncStatus.pulled+=replayed.applied;pulled+=replayed.applied;
    if(replayed.conflicts?.length)await writeConflicts(replayed.conflicts,t('先前暂存的对端操作'));
    const studyChanges=ping.studyChanges===1?1:undefined;
    const indexRequest={studyChanges,eventReceipts:ping.eventReceipts===1?1:undefined};
    const digest=await call<string>('syncIdsAll',{...indexRequest,digestOnly:true});
    const requestBuckets=ping.eventBuckets===1?1:undefined;
    const peerIndex=await post('/sync/ids',{...indexRequest,knownDigest:digest,requestBuckets});
    let difference={toFetch:[] as string[],toSend:[] as string[]};
    if(peerIndex.unchanged!==true||peerIndex.digest!==digest){
      const own:EventIndexListing=indexRequest.eventReceipts
        ?await call<EventIndexListing>('syncIdsAll',indexRequest)
        :{ids:await call<string[]>('syncIdsAll',indexRequest)};
      if(requestBuckets&&peerIndex.bucketRetry===true){
        const reply=await post('/sync/ids',{...indexRequest,knownBuckets:eventBucketDigests(own.ids)});
        difference=eventBucketDifference(own.ids,reply,own.retiredIds);
      }else difference=eventIndexDifference(own.ids,digest,peerIndex,own.retiredIds);
    }
    const {toFetch,toSend}=difference;
    for(let start=0;start<toFetch.length;start+=2000){
      const batch=toFetch.slice(start,start+2000);
      const {ops}=await post('/sync/fetch',{ids:batch});
      signal.throwIfAborted();
      const result=await call('syncApplyOps',{ops});syncStatus.pulled+=result.applied;pulled+=result.applied;
      if(Array.isArray(result.conflicts)&&result.conflicts.length)await writeConflicts(result.conflicts,base);
    }
    for(let start=0;start<toSend.length;start+=2000){
      const batch=toSend.slice(start,start+2000);
      const ops=await call('syncOps',{ids:batch});
      const answer=await post('/sync/push',{ops});
      if(answer&&answer.ok===false&&answer.error==='clock-skew')throw Error(String(answer.detail||t('对端时钟与推送数据不一致。')));
      syncStatus.pushed+=ops.length;pushed+=ops.length;
    }
    if(peerIndex.scheduleChoices===1||peerIndex.scheduleChoices===2){
      await promoteLegacyDecisions();
      const own=await call('syncDecisions');
      const supportsRounds=peerIndex.scheduleChoices===2;
      const remote=(await post('/sync/decisions',{choiceRounds:supportsRounds?1:undefined,studyChanges})).decisions;
      const errors=new Set<string>();
      const compatible=studyChanges?own:own.filter((item:any)=>!isStudyDecision(item));
      const send=supportsRounds?compatible:compatible.filter((item:any)=>!item.round);
      if(send.length!==compatible.length)errors.add(t('对端需更新才能接收再次选择的排程。'));
      for(let i=0;i<send.length;i+=200){
        const result=await post('/sync/decisions',{decisions:send.slice(i,i+200)});
        for(const error of result.errors||[])errors.add(String(error));
      }
      if(Array.isArray(remote))for(let i=0;i<remote.length;i+=200){
        signal.throwIfAborted();
        const result=await call('syncApplyDecisions',{decisions:remote.slice(i,i+200)});
        for(const error of result.errors||[])errors.add(String(error));
      }
      if(errors.size)throw Error([...errors].join(' '));
    }
    if(ping.settingsSync===1){
      try{
        const ownSnapshots=await call<SettingsSnapshot[]>('syncSettingsExport',{deviceId:syncDeviceId});
        const reply=await post('/sync/settings',{snapshots:ownSnapshots,peer:syncDeviceName});
        signal.throwIfAborted();
        const received=await call<SettingsReceiveResult>('syncSettingsReceive',{
          snapshots:Array.isArray(reply?.snapshots)?reply.snapshots:[],
          peer:base,
          deviceId:syncDeviceId,
        });
        const remoteApplied=Array.isArray(reply?.received?.applied)?reply.received.applied.length:0;
        const localApplied=received.applied.length;
        const conflictCount=received.conflicts.length;
        if(localApplied||remoteApplied||conflictCount){
          settingsSummary=t(' · 设置拉取 {0} / 推送 {1}',localApplied,remoteApplied)
            +(conflictCount?t(' / 冲突 {0}',conflictCount):'');
          writeLog(t('设置同步'),JSON.stringify({peer:base,localApplied,remoteApplied,conflicts:conflictCount}));
        }
      }catch(error){
        signal.throwIfAborted();
        recordFailure('settings',base,'',syncErrorMessage(error));
        writeLog(t('设置同步失败 {0}',base),error);
      }
    }
    signal.throwIfAborted();
    if(contentError)throw contentError;
    syncStatus.at=Date.now();
    syncStatus.lastOk=Date.now();
    if(pulled>0||pushed>0||contentSummary||settingsSummary){
      const signature='ok:'+base+':'+pulled+':'+pushed+contentSummary+settingsSummary;
      if(signature!==lastLogSignature){lastLogSignature=signature;
        pushSyncLog({at:Date.now(),peer:base,ok:true,pulled,pushed,ms:Date.now()-startedAt,message:t('拉取 {0} 条 / 推送 {1} 条{2}{3}',pulled,pushed,contentSummary,settingsSummary)});}
    }
    return {deviceId:String(ping.deviceId||'')};
  }

  function isTransientSyncError(error:unknown):boolean{
    const code=(error as {cause?:{code?:string}}|undefined)?.cause?.code??'';
    return code==='ECONNRESET'||code==='EPIPE'||code==='UND_ERR_SOCKET'
      ||code==='UND_ERR_CONNECT_TIMEOUT'||code==='UND_ERR_HEADERS_TIMEOUT'||code==='UND_ERR_BODY_TIMEOUT'
      ||code==='EHOSTUNREACH'||code==='ENETUNREACH'||code==='EAI_AGAIN'
      ||(error as Error|undefined)?.name==='TimeoutError';
  }
  let activeSyncCycle:Promise<void>|undefined;
  let cycleController:AbortController|undefined;
  let automaticSync:ReturnType<typeof setTimeout>|undefined;
  function scheduleAutomaticSync(){
    if(automaticSync)clearTimeout(automaticSync);
    automaticSync=setTimeout(()=>{
      backgroundSync();
      scheduleAutomaticSync();
    },45_000+Math.floor(Math.random()*30_000));
    automaticSync.unref?.();
  }
  let nextSync:ReturnType<typeof setTimeout>|undefined;
  function backgroundSync(){
    if(isDatabaseRunning()&&syncPassphrase)void runSyncCycle().catch(error=>writeLog(t('同步'),error));
  }
  function scheduleSync(){
    clearTimeout(nextSync);
    nextSync=setTimeout(backgroundSync,1000).unref();
  }
  async function nudgePeersToPull(){
    const addresses=[...new Set(lastOkAddresses.filter(address=>nudgeAddresses.has(address)))];
    for(const address of addresses){
      try{await syncPeerPost(address,syncPassphrase)('/sync/notify',{},AbortSignal.timeout(5000));}
      catch{}
    }
  }
  const changePush=createChangePush({
    push:async()=>{
      if(!isDatabaseRunning()||!syncPassphrase)return;
      await runSyncCycle();
      scheduleAutomaticSync();
      await nudgePeersToPull();
    },
    onError:error=>writeLog(t('同步'),error),
  });
  function notifyLocalChange(action?:string){
    if(!syncConfig.enabled||!syncConfig.peers.length||!syncPassphrase)return;
    if(action&&!isLocalChangeAction(action))return;
    changePush.notify();
  }
  let configurationQueue=Promise.resolve();
  function runSyncCycle():Promise<void>{
    if(activeSyncCycle)return activeSyncCycle;
    if(!syncConfig.enabled||!syncConfig.peers.length)return Promise.resolve();
    cycleController=new AbortController();
    activeSyncCycle=performSyncCycle([...syncConfig.peers],cycleController.signal).finally(()=>{
      activeSyncCycle=undefined;cycleController=undefined;
    });
    return activeSyncCycle;
  }
  const transient=(error:unknown)=>{
    const item=error as Error&{cause?:{code?:string};name?:string};
    if(item?.name==='TimeoutError')return true;
    const code=item?.cause?.code||'';
    if(code==='ECONNRESET'||code==='ETIMEDOUT'||code==='EPIPE'||code==='UND_ERR_SOCKET')return true;
    return /fetch failed/i.test(String(item?.message||''));
  };
  async function syncPeerWithRetry(address:string,signal:AbortSignal,onConnect:()=>void):Promise<{deviceId:string}>{
    try{
      return await syncWithPeer(address,signal,onConnect);
    }catch(error){
      if(signal.aborted||!transient(error))throw error;
      await new Promise(resolve=>setTimeout(resolve,1500));
      if(signal.aborted)throw error;
      return await syncWithPeer(address,signal,onConnect);
    }
  }

  const peerBackoff=new Map<string,{failures:number;until:number}>();
  function backoffDelay(failures:number):number{
    const base=[0,2*60_000,5*60_000,15*60_000][Math.min(failures,3)];
    return base*Math.max(0,1+(Math.random()*0.2-0.1));
  }
  async function performSyncCycle(peers:typeof syncConfig.peers,signal:AbortSignal){
    let connected=false,succeeded=0;
    const started=Date.now(),beforePull=syncStatus.pulled,beforePush=syncStatus.pushed;
    const failures:string[]=[];
    const okAddresses:string[]=[];
    const peerResults:any[]=[...(syncStatus.peers||[])];
    syncStatus.running=true;
    syncStatus.lastCheck=started;
    const devices=new Map<string,typeof peers>();
    for(const peer of peers){
      const list=devices.get(peer.name)||[];
      list.push(peer);devices.set(peer.name,list);
    }
    const record=(address:string,name:string,ok:boolean,message:string)=>{
      const hit=peerResults.find(item=>item.address===address);
      const result={name,address,ok,at:Date.now(),message};
      if(hit)Object.assign(hit,result);else peerResults.push(result);
    };
    try{
      for(const [name,addresses] of devices){
        if(signal.aborted)break;
        const learned=deviceIdByName.get(name);
        const discovered=learned?lanDiscovery?.addressesFor(learned)??[]:[];
        const fresh=learned?(Date.now()-(lanDiscovery?.lastSeenAt(learned)??0)<=LAN_ANNOUNCE_TTL_MS):false;
        const extra=discovered.filter(address=>!addresses.some(peer=>peer.address===address)).map(address=>({name,address}));
        const candidates=fresh?[...extra,...addresses]:[...addresses,...extra];
        const backedOff=(peer:{address:string})=>{
          const state=peerBackoff.get(peer.address);
          return Boolean(state&&state.until>Date.now()&&candidates.length>1);
        };
        const winner=await firstReachable(
          (address,probeSignal)=>syncPeerPost(address,syncPassphrase)('/sync/health',{},probeSignal),
          candidates.filter(peer=>!backedOff(peer)).map(peer=>peer.address),{signal});
        const ordered=winner
          ?[...candidates.filter(peer=>peer.address===winner),...candidates.filter(peer=>peer.address!==winner)]
          :candidates;
        let deviceOk=false,lastError:unknown=undefined,lastAddress='',skipped=0,attempted=0;
        for(const peer of ordered){
          if(signal.aborted)break;
          const state=peerBackoff.get(peer.address);
          if(state&&state.until>Date.now()&&candidates.length>1){skipped++;continue;}
          attempted++;
          const startedAt=Date.now();
          syncStatus.activePeer=peer.address;
          try{
            const reachable=await syncPeerWithRetry(peer.address,signal,()=>{connected=true;syncStatus.connected=true;});
            if(reachable?.deviceId)deviceIdByName.set(name,reachable.deviceId);
            peerBackoff.delete(peer.address);
            succeeded+=1;deviceOk=true;
            okAddresses.push(peer.address);
            record(peer.address,name,true,'');
            break;
          }catch(error){
            if(signal.aborted)break;
            lastError=error;lastAddress=peer.address;
            const count=(peerBackoff.get(peer.address)?.failures??0)+1;
            peerBackoff.set(peer.address,{failures:count,until:Date.now()+backoffDelay(count)});
            const message=syncErrorMessage(error);
            const kind=failureKind(error);
            recordFailure(kind,name,peer.address,message);
            record(peer.address,name,false,message);
            const signature='error:'+name+'@'+peer.address+':'+message;
            if(signature!==lastLogSignature){lastLogSignature=signature;
              pushSyncLog({at:Date.now(),peer:name,ok:false,pulled:0,pushed:0,ms:Date.now()-startedAt,message,kind});}
          }
        }
        if(!deviceOk&&(attempted>0||!skipped)){
          const message=lastError?syncErrorMessage(lastError):t('连接超时（5 秒）。');
          failures.push(name+'（'+candidates.map(peer=>peer.address).join(' / ')+'）：'+message);
        }
      }
    }finally{
      lastOkAddresses=okAddresses;
      syncStatus.connected=connected&&!signal.aborted;
      syncStatus.okPeers=succeeded;
      syncStatus.failedPeers=failures.length;
      syncStatus.peers=peerResults;
      syncStatus.activePeer='';
      syncStatus.error=failures.join('；');
      if(failures.length){
        const signature='fail:'+failures.join('|');
        if(signature!==lastFailureSignature){lastFailureSignature=signature;writeLog(t('同步失败'),failures.join('；'));}
      }else lastFailureSignature='';
      const day=new Date().toISOString().slice(0,10);
      if(!failures.length&&succeeded>0&&day!==lastHeartbeatDay){
        lastHeartbeatDay=day;
        writeLog(t('同步心跳'),JSON.stringify({ok:true,peers:peers.length,devices:devices.size,lastOk:syncStatus.lastOk,at:started,version:getVersion()}));
      }
      syncStatus.lastCycle={pulled:syncStatus.pulled-beforePull,pushed:syncStatus.pushed-beforePush,ms:Date.now()-started,failed:failures.length};
      syncStatus.running=false;
    }
  }

  const failureEvents:Array<{at:number;kind:SyncFailureKind;peer:string;address:string;message:string}>=[];
  const failureCounts:Partial<Record<SyncFailureKind,number>>={};
  let failureTotal=0;
  function recordFailure(kind:SyncFailureKind,peer:string,address:string,message:string){
    failureTotal+=1;
    failureCounts[kind]=(failureCounts[kind]??0)+1;
    failureEvents.unshift({at:Date.now(),kind,peer,address,message});
    if(failureEvents.length>20)failureEvents.length=20;
  }
  function failureState(){
    return {total:failureTotal,counts:{...failureCounts},recent:[...failureEvents]};
  }

  function registerIpc(ipcMain:Pick<IpcMain,'handle'>){
    const state=async(light=false)=>{
      let settingsConflicts=0;
      try{if(!light&&isDatabaseRunning())settingsConflicts=(await call<SettingsConflict[]>('syncSettingsConflicts')).length;}catch{}
      return {status:{...syncStatus,conflicts:light?Number(syncStatus.conflicts)||0:(await listScheduleConflicts()).length,failures:failureState()},config:syncConfig,deviceId:syncDeviceId,deviceName:syncDeviceName,
        hasPassphrase:Boolean(syncPassphrase),addresses:localAddresses(),port:syncConfig.port,settingsConflicts};
    };
    ipcMain.handle('sync:configure',async(event,payload:unknown)=>{
      if(!isMainWindow(event.sender))throw Error(t('无效请求。'));
      const input=(payload||{}) as {enabled?:unknown;startEnabled?:unknown;port?:unknown;peers?:unknown;passphrase?:unknown;name?:unknown};
      const update=configurationQueue.then(async()=>{
        if(!isDatabaseRunning())throw Error(t('资料库暂不可用。'));
        await waitForDatabase();
        const config={enabled:typeof input.enabled==='boolean'?input.enabled:syncConfig.enabled,
          startEnabled:typeof input.startEnabled==='boolean'?input.startEnabled:syncConfig.startEnabled,
          port:input.port===undefined?syncConfig.port:Math.max(1024,Math.min(65535,Math.floor(Number(input.port)||38641))),
          peers:input.peers===undefined?syncConfig.peers:normalizePeers(input.peers)};
        const passphrase=typeof input.passphrase==='string'?input.passphrase:syncPassphrase;
        const name=typeof input.name==='string'?input.name.trim().slice(0,80)||hostname():syncDeviceName;
        await call('syncSaveSettings',{config,secret:{pass:Buffer.from(passphrase,'utf8').toString('base64')},name});
        const changedSecret=passphrase!==syncPassphrase;
        const changedPeers=JSON.stringify(config.peers)!==JSON.stringify(syncConfig.peers);
        const restart=config.enabled!==syncConfig.enabled||config.port!==syncConfig.port||changedSecret||(config.enabled&&!syncServer?.listening);
        syncConfig=config;syncPassphrase=passphrase;syncDeviceName=name;
        if(restart||changedPeers){
          cycleController?.abort();
          if(restart)await startSyncServer();
          await activeSyncCycle;
          syncStatus.connected=false;
          syncStatus.error='';
          if(config.enabled)scheduleSync();
        }
        return state();
      });
      configurationQueue=update.then(()=>{},()=>{});
      return update;
    });
    ipcMain.handle('sync:now',async(event)=>{
      if(!isMainWindow(event.sender))throw Error(t('无效请求。'));
      await runSyncCycle();
      return state();
    });
    ipcMain.handle('sync:full-content',async(event)=>{
      if(!isMainWindow(event.sender))throw Error(t('无效请求。'));
      if(!contentSync)throw Error(t('卡片内容同步未启用。'));
      await waitForDatabase();
      const prepared=await call<{queued:number;captured:number}>('syncContentPrepareFull');
      if(syncConfig.enabled&&syncConfig.peers.length)await runSyncCycle();
      return {...await state(),prepared};
    });
    ipcMain.handle('sync:conflicts',async(event)=>{
      if(!canHandleConflicts(event.sender))throw Error(t('无效请求。'));
      const items=await listScheduleConflicts();
      if(contentSync)items.push(...await call<SyncConflictItem[]>('syncContentConflicts'));
      return {count:new Set(items.map(item=>item.nodeId)).size,items};
    });
    ipcMain.handle('sync:conflict-history',async(event)=>{
      if(!canHandleConflicts(event.sender))throw Error(t('无效请求。'));
      const content=readContentHistory();
      const schedule:Array<{file:string;at:number;peer:string;nodeId:string}>=[];
      try{
        const dir=join(conflictsDir,'resolved');
        for(const name of readdirSync(dir).filter((file:string)=>file.endsWith('.json')).sort().reverse().slice(0,100)){
          let info:any={};
          try{info=JSON.parse(readFileSync(join(dir,name),'utf8'));}catch{}
          schedule.push({file:name,at:Number(info.at)||0,peer:String(info.peer||''),nodeId:String(info.nodeId||'')});
        }
      }catch{}
      const stored=await call<StoredScheduleConflict[]>('syncConflictRecords',{includeArchived:true});
      for(const record of stored)if(record.archived&&!schedule.some(item=>item.file===record.file))
        schedule.push({file:record.file,at:record.at,peer:record.peer,nodeId:record.detail.nodeId});
      schedule.sort((a,b)=>b.at-a.at);
      return {content,schedule:schedule.slice(0,100)};
    });
    ipcMain.handle('sync:resolve-conflict',async(event,file:unknown,choice:unknown)=>{
      if(!canHandleConflicts(event.sender)||!isConflictFile(file)||(choice!=='local'&&choice!=='incoming'))
        throw Error(t('无效的冲突选择。'));
      const conflict=await readScheduleConflict(file);
      const result=await call('syncResolveConflict',{file,choice,conflict});
      await archiveConflict(file,'已选择');
      if(syncConfig.enabled&&syncConfig.peers.length)scheduleSync();
      return result;
    });
    ipcMain.handle('sync:choose-content',async(event,nodeId:unknown,heads:unknown,selected:unknown)=>{
      if(!contentSync||!canHandleConflicts(event.sender)||typeof nodeId!=='string'||!nodeId||
          !Array.isArray(heads)||!heads.every(isVersionId)||!isVersionId(selected))throw Error(t('无效的冲突选择。'));
      if(isEditingElsewhere(event.sender,nodeId))throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
      const result=await call('syncChooseContent',{nodeId,heads,selected});
      let title='';
      try{title=String((await call<{title?:string}|null>('get',{id:nodeId}))?.title||'');}catch{}
      await appendContentHistory({at:Date.now(),nodeId,choice:'version',versionId:selected,title});
      if(syncConfig.enabled&&syncConfig.peers.length)scheduleSync();
      return result;
    });
    ipcMain.handle('sync:discard-content',async(event,nodeId:unknown)=>{
      if(!contentSync||!canHandleConflicts(event.sender)||typeof nodeId!=='string'||!nodeId)throw Error(t('无效的冲突处理。'));
      if(isEditingElsewhere(event.sender,nodeId))throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
      const result=await call('syncDiscardContent',{nodeId});
      let title='';
      try{title=String((await call<{title?:string}|null>('get',{id:nodeId}))?.title||'');}catch{}
      await appendContentHistory({at:Date.now(),nodeId,choice:'discard',versionId:'',title});
      if(syncConfig.enabled&&syncConfig.peers.length)scheduleSync();
      return result;
    });
    ipcMain.handle('sync:test-peer',async(event,address:unknown)=>{
      if(!isMainWindow(event.sender)||typeof address!=='string'||!syncConfig.peers.some(peer=>peer.address===address))
        throw Error(t('请先添加该对端。'));
      const started=Date.now();
      try{
        const reply=await syncPeerPost(address,syncPassphrase)('/sync/health',{},AbortSignal.timeout(5000));
  if(!['kasaneri','leafloop','IncrementalReading'].includes(reply?.app)||!Number.isFinite(reply.now))
          return {ok:false,message:t('对端返回了无效响应。')};
        const duration=Date.now()-started;
        const skew=Math.abs(reply.now-started-duration/2);
        if(skew>SYNC_CLOCK_TOLERANCE_MS)
          return {ok:false,message:t('时钟偏差 {0} 秒，请先校准两端系统时间。',Math.round(skew/1000))};
        return {ok:true,message:t('连接正常 · {0} ms',duration)};
      }catch(reason){
        const error=reason as Error&{status?:number;cause?:{code?:string}};
        if(error.status===401)return {ok:false,message:t('口令不一致（401）。')};
        if(error.status===408)return {ok:false,message:t('时钟偏差超出容差，请校准两端系统时间。')};
        if(error.status===404)return {ok:false,message:t('对端不支持连接测试，请更新对端。')};
        if(error.name==='TimeoutError')return {ok:false,message:t('连接超时（5 秒）。')};
        if(error.cause?.code==='ECONNREFUSED')return {ok:false,message:t('连接被拒绝，请检查对端程序和端口。')};
        return {ok:false,message:error.status?t('对端返回 HTTP {0}。',error.status):t('连接失败，请检查对端地址和网络。')};
      }
    });
    ipcMain.handle('sync:status',async(event,payload)=>{
      if(!isMainWindow(event.sender))throw Error(t('无效请求。'));
      return state(Boolean((payload as {light?:boolean}|undefined)?.light));
    });
    ipcMain.handle('sync:settings-conflicts',async(event)=>{
      if(!isMainWindow(event.sender))throw Error(t('无效请求。'));
      await waitForDatabase();
      return call<SettingsConflict[]>('syncSettingsConflicts');
    });
    ipcMain.handle('sync:resolve-settings-conflict',async(event,key:unknown,choice:unknown)=>{
      if(!isMainWindow(event.sender)||typeof key!=='string'||!key||(choice!=='local'&&choice!=='remote'))
        throw Error(t('无效的设置冲突选择。'));
      await waitForDatabase();
      const resolved=await call<SettingsSnapshot>('syncSettingsResolve',{key,choice,deviceId:syncDeviceId});
      if(syncConfig.enabled&&syncConfig.peers.length)scheduleSync();
      return resolved;
    });
  }

  async function loadSettings(){
    const saved=await call<{startEnabled?:boolean;port?:number;peers?:unknown}>('settingGet',{key:'syncSettings'});
    const startEnabled=saved?.startEnabled??syncDefault.startEnabled;
    syncConfig={enabled:startEnabled,startEnabled,port:saved?.port||syncDefault.port,peers:normalizePeers(saved?.peers)};
    try{const savedName=await call<string|null>('settingGet',{key:'syncDeviceName'});if(savedName)syncDeviceName=String(savedName);}catch{}
    try{const secret=await call<{pass?:string}|null>('settingGet',{key:'syncSecret'});
      if(secret?.pass)syncPassphrase=Buffer.from(secret.pass,'base64').toString('utf8');}catch{}
    await startSyncServer();
    try{
      lanDiscovery?.close();
      lanDiscovery=createLanDiscovery({
        deviceId:syncDeviceId,
        name:()=>syncDeviceName,
        port:()=>syncConfig.port,
        staticAddresses:()=>localAddresses().map(item=>item.address),
        unicastTargets:()=>syncConfig.peers.map(peer=>peer.address.split(':')[0]).filter(Boolean),
        cacheFile:join(stateDir,'sync-discovered.json'),
        onAnnounce:peer=>{
          const name=[...deviceIdByName.entries()].find(([,id])=>id===peer.deviceId)?.[0];
          if(name){
            deviceIdByName.set(name,peer.deviceId);
            for(const address of peer.addresses)peerBackoff.delete(address+':'+peer.port);
            scheduleSync();
          }
          if(announcedDevices.has(peer.deviceId))return;
          announcedDevices.add(peer.deviceId);
          writeLog(t('局域网发现对端'),JSON.stringify({device:peer.name||peer.deviceId,addresses:peer.addresses,port:peer.port}));
        },
      });
      for(const peer of lanDiscovery.snapshot()){
        const match=syncConfig.peers.find(item=>peer.addresses.includes(item.address.split(':')[0]));
        if(match)deviceIdByName.set(match.name,peer.deviceId);
      }
    }catch{}
    await listScheduleConflicts().catch(()=>{});
    scheduleAutomaticSync();
    scheduleSync();
    const collectGarbage=()=>{
      void call<{nodes:number;versions:number;skipped:string;memory?:number}>('syncContentGc',{olderThanMs:90*24*60*60*1000,
        requiredPeerIds:syncConfig.peers.map(peer=>deviceIdByName.get(peer.name)||'')})
        .then(result=>{if(result?.versions||result?.memory)writeLog(t('版本回收'),JSON.stringify(result));})
        .catch(()=>{});
    };
    collectGarbage();
    setInterval(collectGarbage,24*60*60*1000).unref();
  }

  return {registerIpc,loadSettings,notifyLocalChange,
    stopDiscovery:()=>{changePush.stop();lanDiscovery?.close();}};
}
