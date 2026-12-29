const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),{join}=require('node:path');
const source=fs.readFileSync(join(__dirname,'../src/sync/runtime/worker-pool.ts'),'utf8');
const js=require('esbuild').transformSync(source,{format:'cjs',loader:'ts'}).code;
const mod={};
const countsSource=fs.readFileSync(join(__dirname,'../src/core/sync-conflict-counts.ts'),'utf8');
const countsMod={exports:{}};
Function('module','exports','require',require('esbuild').transformSync(countsSource,{format:'cjs',loader:'ts'}).code)(countsMod,countsMod.exports,id=>{throw Error(id)});
Function('module','exports','require',js)(mod,{},id=>{
  if(id.endsWith('/i18n'))return {t:v=>v};
  if(id==='../../core/sync-conflict-counts')return countsMod.exports;
  if(id==='./state-store')return {refreshSettingsConflicts:async()=>{}};
  if(id==='./session-data')return {createSessionState:deps=>({state:{deps,config:{enabled:true},passphrase:'local'},conflicts:{listScheduleConflicts:async()=>[]}}),syncPaths:()=>({}),readSyncSettings:async()=>{}};
  throw Error(id);
});
const counts=n=>({clearPending:n,clearDisputes:n+1,clearRatings:n+2});
const task=(key='shared')=>({entry:{id:'same-id',sharedId:key}});
function setup(t){
 const calls=[];
 let current=task();
 const pool=mod.exports.createWorkerPool({writeLog:()=>{}},{},{idleMs:20000,open:()=>({
   ready:Promise.resolve(),available:true,close:async()=>{},request:()=>new Promise((resolve,reject)=>calls.push({resolve,reject})),
 })},{live:j=>j===current,wake(){},request(){}});
 t.after(()=>pool.stop());
 return {pool,calls,job:()=>current,switchTo:key=>current=task(key),read:lease=>lease.state.deps.call('syncPendingCounts')};
}
test('同租约晚返回的旧结果不能盖掉新值；缺项、失败、负数不能冒充零',async t=>{
 const {pool,job,read,calls}=setup(t),a=await pool.borrow(job());
 const x=read(a),y=read(a);
 calls[1].resolve(counts(4));await y;calls[0].resolve(counts(0));await x;
 assert.deepEqual(job().clearCounts,counts(4));
 for(const bad of [undefined,-1,0.1,NaN,'1',Number.MAX_SAFE_INTEGER+1]){
   const p=read(a);calls.at(-1).resolve({...counts(1),clearPending:bad});await p;
   assert.deepEqual(job().clearCounts,{});
 }
 const p=read(a);calls.at(-1).reject(Error('fault'));await assert.rejects(p,/fault/);
 assert.deepEqual(job().clearCounts,{});
 a.release();
});
for(const mode of ['same-job','new-share','switch-back'])test('跨租约迟到回调 '+mode,async t=>{
 const {pool,job,read,calls,switchTo}=setup(t);
 const a=await pool.borrow(job()),old=read(a);
 a.release();await pool.retire(job().entry.id);
 if(mode!=='same-job')switchTo('other');
 if(mode==='switch-back')switchTo('shared');
 const b=await pool.borrow(job());
 const fresh=read(b);calls[1].resolve(counts(8));await fresh;
 calls[0].resolve(counts(0));await assert.rejects(old);
 assert.deepEqual(job().clearCounts,counts(8));
 await assert.rejects(read(a));assert.equal(calls.length,2);
 assert.deepEqual(job().clearCounts,counts(8));
 b.release();
});
