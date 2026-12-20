/** 验证管理窗口排序边界、过期响应、快照兼容、有限流量采样与按需库存。 */
const assert = require('node:assert/strict');
const {test, after} = require('node:test');
const {mkdtempSync, rmSync, writeFileSync, mkdirSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {resolve, join, dirname, basename} = require('node:path');
const {once}=require('node:events');
const {gzipSync}=require('node:zlib');
const {buildSync}=require('esbuild');

const temp=mkdtempSync(join(tmpdir(),'kn-sync-views-'));
after(()=>{
  assert.equal(dirname(resolve(temp)),resolve(tmpdir()));
  assert.match(basename(temp),/^kn-sync-views-/);
  rmSync(temp,{recursive:true,force:true,maxRetries:3});
});
function bundle(name,source){
  const outfile=join(temp,name+'.cjs');
  buildSync({stdin:{contents:source,resolveDir:resolve(__dirname,'../src'),loader:'ts'},platform:'node',
    format:'cjs',external:['electron'],bundle:true,outfile});
  return require(outfile);
}
const model = bundle('views',"export * from './ui/preferences/sync-overview/model';export * from './app/library-host/sync-storage';");
const {syncRow}=bundle('background',"export {syncRow} from './sync/runtime/worker-pool';");
const client = bundle('client',"export * from './sync/auth-transport/traffic';export {syncPeerPost} from './sync/auth-transport/peers';");
const library={id:'one',name:'First',sharedId:'abc',createdAt:'2025-02-01'};
test('回溯核对限定当前库和有效邀请，匹配、不同和离线设备分别显示',()=>{
 const checks={sharedId:'abc',generation:'1'.repeat(64),peers:[
  {deviceId:'a',inviteId:'i',matched:true,at:1},{deviceId:'b',inviteId:'j',matched:false,at:2},
  {deviceId:'c',inviteId:'old',matched:true,at:3}]};
 const shares=['a','b','c','d'].map((deviceId,i)=>({sharedId:'abc',deviceId,inviteId:['i','j','new','k'][i],status:i===3?'revoked':'accepted'}));
 const state=runtime();state.status.restoreChecks=checks;
 const display=()=>model.libraryRows(state,shares,100000)(library,true);
 assert.deepEqual(display().restoreDevices.map(d=>d.check?.matched),[true,false,undefined]);
 assert.equal(display().badge.title,'部分设备的恢复记录不同');
 assert.deepEqual(model.libraryRows(state,shares)(library,false).restoreDevices,[]);
 checks.sharedId='other';assert.deepEqual(display().restoreDevices,[]);
});
const runtime=(extra={})=>({
  config:{enabled:true,peers:[{name:'peer',address:'local'}]},
  status:{lastCheck:99999,lastOk:99999,okPeers:1,error:'',logs:[]},
  ...extra,
});
const row=(phase,extra={})=>({libraryId:'one',sharedId:'abc',phase,lastOk:99999,...extra});
const view=(entry,extra={},shares=[],active=false)=>model.libraryRows(runtime(extra),shares,100000)(entry,active);

test('后台记录须同时匹配本机和共享 ID，旧快照不得冒充已完成',()=>{
  assert.equal(view(library).ready,false);
  const mismatch=view(library,{libraries:[row('complete',{sharedId:'old'})]});
  assert.equal(mismatch.ready,false);
  assert.equal(mismatch.conflicts,undefined);
  assert.equal(mismatch.badge.title,'未打开');
  assert.equal(view(library,{libraries:[row('complete')]}).badge.state,'ok');
  assert.equal(view(library,{libraries:[row('complete',{lastOk:0})]}).badge.state,'warning');
  assert.equal(view(library,{libraries:[row('complete',{conflicts:3})]}).badge.state,'warning');
  const active=view(library,{},[],true);
  assert.equal(active.badge.state,'ok');
  assert.equal(active.ready,false);
  assert.equal(view(library,{status:{pendingItems:[{reason:'cycle'}]}},[],true).conflicts,1);
});
test('区分待确认、离线、同步中、失败、禁用及单库暂停和全局暂停',()=>{
  const invite={status:'pending',sharedId:'abc'};
  assert.equal(view(library,{libraries:[row('pending')]},[invite]).badge.title,'等待确认');
  assert.equal(view(library,{libraries:[row('pending')]},[invite,{...invite,status:'accepted'}]).badge.title,'等待同步');
  for (const [phase,label] of [['offline','离线'],['syncing','正在同步…'],['failed','同步失败'],['disabled','同步已停用']])
    assert.equal(view(library,{libraries:[row(phase)]}).badge.title,label);
  const both=view(library,{paused:true,libraries:[row('paused',{paused:true})]});
  assert.equal(both.paused,true);
  assert.equal(both.globalPause,true);
  assert.equal(view(library,{paused:true,libraries:[row('paused',{paused:false})]}).paused,false);
  assert.equal(view({...library,syncEnabled:false},{paused:true,libraries:[row('complete')]}).disabled,true);
});
test('设备状态不把旧连接当在线，速率区分未测量和空闲，事件有界',()=>{
  const device={deviceId:'abc',addresses:['local']};
  const state=runtime({status:{peers:[{name:'X',address:'local',at:500,ok:true}]}});
  assert.equal(model.deviceStatus(state,device,601000).state,'off');
  assert.equal(model.deviceStatus(state,device,1000).state,'ok');
  assert.equal(model.deviceStatus(state,{...device,traffic:{up:2,down:0}},1000).state,'running');
  assert.equal(model.deviceStatus(state,{...device,paused:true},1000).state,'off');
  assert.equal(model.elapsed(90062),'25:01:02');
  assert.match(model.rates({down:1024,up:null}),/1\.0 KiB\/s.*—/);
  assert.match(model.rates({down:0,up:1048576}),/0 B\/s.*1\.00 MiB\/s/);
  assert.equal(model.timestamp(Infinity,'n/a'),'n/a');
  state.status.logs=Array.from({length:100},(_,i)=>({ok:i%2===0,at:i,message:'change'}));
  assert.equal(model.eventRows(state,false).length,30);
  assert.equal(model.eventRows(state,true).length,15);
  assert.ok(model.eventRows(state,true).every(item=>item.ok));
});

test('可见时合并轮询、写后补刷，拒绝旧结果和重入，失败后可继续操作',async()=>{
  let visible=true;
  const pending=[],painted=[],errors=[];
  const scheduler = model.createRefresh(()=> new Promise((resolve,reject)=>pending.push({resolve,reject})),data=>painted.push(data),()=>errors.push('failed'),()=>visible);
  const before=scheduler.refresh();
  for(let i=0;i<150;i++)void scheduler.refresh();
  assert.equal(pending.length,1);
  let finish;
  const write=scheduler.change(()=>new Promise(resolve=>{finish=resolve}));
  assert.equal(await scheduler.change(()=>assert.fail('unexpected double click')),false);
  finish();
  assert.equal(await write,true);
  pending[0].resolve('old');
  await new Promise(r=>setImmediate(r));
  assert.equal(pending.length,2);
  pending[1].resolve('updated');
  await before;
  assert.deepEqual(painted,['updated']);
  const hidden=scheduler.refresh();
  visible=false;
  pending[2].resolve('hidden');
  await hidden;
  await scheduler.refresh();
  assert.equal(pending.length,3);
  assert.deepEqual(painted,['updated']);
  visible=true;
  await assert.rejects(scheduler.change(async()=>{throw Error('disk busy')}),/disk busy/);
  pending[3].reject(Error('unavailable'));
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(errors,['failed']);
  const recovered=scheduler.refresh();pending[4].resolve('ok');await recovered;
  assert.deepEqual(painted,['updated','ok']);
});
test('五秒完整窗口按方向和设备隔离，未知长度不伪造数值，过期后归零',()=>{
  let now=100;
  const m=client.createTrafficMeter(()=>now);
  m.record(5000,2500,'a');
  m.record(1000,null,'b');
  assert.deepEqual(m.read(),{down:0,up:0});
  now=250;
  assert.deepEqual(m.read('a'),{down:1000,up:500});
  assert.deepEqual(m.read('b'),{down:200,up:null});
  assert.deepEqual(m.read(),{down:1200,up:null});
  m.forget('a');
  assert.deepEqual(m.read('a'),{down:0,up:0});
  now=5000;
  assert.equal(m.read().down,1200);
  now=5250;
  assert.deepEqual(m.read(),{down:0,up:0});
  for(let n=0;n<=128;n++)m.record(50,50,'peer'+n);
  now=5500;
  assert.equal(m.read('peer0').down,0);
  assert.equal(m.read('peer128').down,10);
  assert.equal(m.read().up,1290);
  m.record(100,300,'peer128');now=5750;
  assert.deepEqual(m.read('peer128'),{down:30,up:70});
  now=500000;
  assert.deepEqual(m.read('peer128'),{down:0,up:0});
});
test('正常回环请求仅在成功完成时记录真实 UTF-8 请求和 gzip 响应，健康探测不混入',async()=>{
  const endpoints=bundle('server',"export * from './sync/auth-transport';");
  const secret='synthetic-sync-traffic';
  const verify=endpoints.createSyncRequestVerifier(':memory:');
  const entries=Array.from({length:512},(_,i)=>({id:String(i).padStart(64,'0'),seq:i+1}));
  const payload={entries,more:false,lastSeq:entries.length,indexId:'synthetic-index'};
  const server = endpoints.createSyncHttpServer({
    contentSync:true,passphrase:()=>secret,verify,waitForDatabase:async()=>{},
    call:async action=>action==='syncContentList'?payload:{},getVersion:()=>'test',deviceId:'peer',
    async promoteLegacyDecisions(){},async writeConflicts(){},onError(){}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    const post=client.syncPeerPost('127.0.0.1:'+server.address().port,secret,'device');
    await post('/sync/health',{});
    const data={since:0,label:'合成测试'};
    const result=await post('/sync/content/ids',data);
    assert.equal(result.entries.length,entries.length);
    await new Promise(r=>setTimeout(r,270));
    const written=Buffer.byteLength(JSON.stringify(data));
    const received=gzipSync(Buffer.from(JSON.stringify(payload))).length;
    assert.deepEqual(client.syncTraffic.read('device'),{up:written/5,down:received/5});
    assert.deepEqual(endpoints.syncTraffic.read(),{down:written/5,up:received/5});
  }finally{
    server.closeAllConnections();
    await new Promise(r=>server.close(r));
    verify.close();
  }
});
test('库存只统计四个固定文件，识别历史库缺失、非文件和切库后迟到的结果',async()=>{
  const dir=join(temp,'synthetic');
  mkdirSync(dir);
  writeFileSync(join(dir,'library.sqlite'),'abc');
  writeFileSync(join(dir,'history.sqlite-wal'),'12345');
  writeFileSync(join(dir,'ignored.bin'),'ignore');
  let read;
  let owner={};
  model.registerSyncStorage({handle:(key,fn)=>{assert.equal(key,'sync:storage');read=fn}},
    {isSyncWindow:()=>true},()=>({owner,path:dir,libraryId:'one'}));
  const info=await read({});
  assert.equal(info.files,2);
  assert.equal(info.bytes,8);
  assert.equal(info.missing,true);
  const late=read({});
  owner={};
  await assert.rejects(late,/切换/);
  mkdirSync(join(dir,'history.sqlite'));
  await assert.rejects(read({}),/无法读取/);
});

for(const counts of [{clearPending:1},{clearDisputes:2},{clearRatings:3},
  {clearPending:1,clearDisputes:2,clearRatings:3,conflicts:4}]){
  test('后台库清除等待与当前库提示一致 '+JSON.stringify(counts),()=>{
    const state=runtime();
    state.failureEvents=[];
    Object.assign(state.status,{conflicts:0,settingsConflicts:0,contentConflicts:0},counts);
    const cached=JSON.parse(JSON.stringify(syncRow(library,state)));
    const front=view(library,state,[],true),back=view(library,{libraries:[cached]});
    assert.equal(front.badge.state,'warning');
    assert.deepEqual(back.badge,front.badge);
    assert.equal(back.conflicts,counts.conflicts||0);
    assert.equal(view(library,{libraries:[cached]},[],true).badge.state,'ok');
    assert.equal(view(library,{libraries:[{...cached,sharedId:'old'}]}).ready,false);
  });
}
test('后台库清除等待不盖过停用、运行、失败、待确认或过期状态',()=>{
  for(const phase of ['paused','disabled','syncing','offline','failed','pending']){
    const badge=extra=>view(library,{libraries:[row(phase,extra)]}).badge;
    assert.deepEqual(badge({clearPending:1}),badge({}));
  }
  const stale=row('complete',{lastOk:0,clearPending:1});
  assert.equal(view(library,{libraries:[stale]}).badge.title,'尚未确认连接');
  const fresh=row('complete',{clearPending:1});
  assert.equal(view(library,{libraries:[fresh]},[{sharedId:'abc',status:'pending'}]).badge.title,'等待确认');
  assert.equal(view(library,{libraries:[row('complete',{clearPending:0})]}).badge.state,'ok');
});

test('清除状态未知时保留后台库普通冲突提示，不覆盖暂停和过期状态',()=>{
  const badge=(extra,phase='complete')=>view(library,{libraries:[row(phase,{clearCountsUnknown:true,...extra})]}).badge;
  assert.equal(badge({}).state,'warning');
  assert.match(badge({}).title,/同步状态不可用/);
  assert.match(badge({conflicts:3}).title,/3 项冲突待处理.*同步状态不可用/);
  assert.equal(badge({},'paused').title,'已暂停');
  assert.equal(badge({lastOk:0}).title,'尚未确认连接');
});

test('当前与后台资料库的恢复冲突及超过 200 条的结构冲突只计一次',()=>{
  const state=runtime();state.failureEvents=[];
  Object.assign(state.status,{conflicts:1,settingsConflicts:2,contentConflicts:3,contentPending:2,
    pendingItems:[{reason:'restore'},{reason:'attachment'}]});
  const current=()=>view(library,state,[],true);
  assert.equal(current().conflicts,7);
  assert.equal(syncRow(library,state).conflicts,7);
  assert.match(current().badge.title,/7 项冲突.*1 张卡片待写回/);
  state.status.pendingItems=Array.from({length:200},()=>({reason:'children'}));
  for(const n of [204,0]){
    Object.assign(state.status,{structureConflicts:n,contentPending:n});
    const back=view(library,{libraries:[syncRow(library,state)]});
    assert.equal(current().conflicts,6+n);
    assert.equal(back.conflicts,6+n);
    assert.doesNotMatch(current().badge.title,/待写回/);
  }
});

test('前 200 项只有待写回时，汇总仍含后续四种结构冲突，普通内容分叉独立计数',async()=>{
  const {SYNC_HANDLERS,pullContentVersions}=bundle('structure-report',`
    export {SYNC_HANDLERS} from './worker/handlers/sync';
    export {pullContentVersions} from './sync/auth-transport/content-transport';
  `);
  const reasons=[...Array(200).fill('parent'),'children','cycle','restore','structure'];
  const outcomes=reasons.map((reason,i)=>({nodeId:String(i),result:{status:'pending',reason,ids:[]}}));
  outcomes.push({nodeId:'fork',result:{status:'conflict'}});
  const ctx={ops:{contentJournal:()=>({applyPending:()=>outcomes})},repository:{getNode:()=>null}};
  const report=await pullContentVersions(async()=>({ids:[],nextAfter:null}),async action=>{
    if(action==='syncContentMissing')return [];
    assert.equal(action,'syncContentApply');
    return SYNC_HANDLERS.syncContentApply(ctx,null,{});
  });
  assert.equal(report.waiting.length,200);
  assert.ok(report.waiting.every(item=>item.reason==='parent'));
  assert.equal(report.pending,204);
  assert.equal(report.structureConflicts,4);
  assert.equal(report.conflicts,1);
  const state=runtime();state.failureEvents=[];
  Object.assign(state.status,{conflicts:0,settingsConflicts:0,contentConflicts:report.conflicts,
    contentPending:report.pending,pendingItems:report.waiting,structureConflicts:report.structureConflicts});
  const current=view(library,state,[],true);
  assert.match(current.badge.title,/5 项冲突.*200 张卡片待写回/);
  assert.equal(syncRow(library,state).conflicts,5);
});

test('本机计数只在三项均可核实时有效，读取失败和未打开库不显示为零', async () => {
  const { refreshPendingCounts } = bundle(
    'local-progress',
    "export {refreshPendingCounts} from './sync/runtime/state-store';",
  );
  const state = {
    status: {},
    deps: { call: async () => ({ dirty: 0, staged: 3, pending: 1 }), isDatabaseRunning: () => true, writeLog() {} },
  };
  await refreshPendingCounts(state);
  assert.equal(state.status.pendingCountsKnown, true);
  assert.equal(state.status.dirtyContent, 0);
  assert.equal(state.status.stagedOps, 3);
  assert.equal(state.status.contentPending, 1);
  for (const bad of [undefined, -1, 0.5, '1', NaN]) {
    state.deps.call = async () => ({ dirty: 1, staged: bad, pending: 1 });
    await refreshPendingCounts(state);
    assert.equal(state.status.pendingCountsKnown, false);
  }
  state.deps.call = async () => {
    throw Error('offline');
  };
  await refreshPendingCounts(state);
  assert.equal(state.status.pendingCountsKnown, false);
  state.deps.isDatabaseRunning = () => false;
  await refreshPendingCounts(state);
  assert.equal(state.status.pendingCountsKnown, false);
});
