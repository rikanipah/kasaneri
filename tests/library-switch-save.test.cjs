/** 测试切库两步保存屏障的回执集合、迟到消息和生命周期。 */
const {test,after} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {mkdtempSync,unlinkSync,rmdirSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {setImmediate:next, setTimeout:delay} = require('node:timers/promises');
const {buildSync} = require('esbuild');
const root = mkdtempSync(join(tmpdir(),'kn-switch-barrier-'));
const outfile = join(root,'switch.cjs');
after(()=>{unlinkSync(outfile);rmdirSync(root)});
buildSync({entryPoints:[join(__dirname,'../src/app/window-host/switch-barrier.ts')],platform:'node',format:'cjs',bundle:true,outfile});
const {createSwitchBarrier}=require(outfile);

function windowFixture(){
 const messages=[];
 const wc=Object.assign(new EventEmitter(),{
   isDestroyed:()=>false,isLoadingMainFrame:()=>false,isCrashed:()=>false,
   send:(name,token,phase,allowPreferences)=>{assert.equal(name,'reading:switch-save');messages.push({token,phase,allowPreferences})},
   reloadIgnoringCache:()=>{wc.reloads++;wc.emit('did-navigate')},reloads:0,
 });
 return {messages,webContents:wc,isDestroyed:()=>false};
}

function fixture(count=3,timeout=3000){
 const ipc=new EventEmitter();
 const wins=Array.from({length:count},windowFixture);
 let closes=0;
 const barrier=createSwitchBarrier(()=>[...wins],()=>wins[0],()=>{closes++},timeout);
 barrier.bind(ipc);
 const ack=(win,ok=true,msg=win.messages.at(-1))=>ipc.emit('reading:switch-ready',{sender:win.webContents},msg.token,msg.phase,ok);
 const wave=async()=>{for(const win of wins)ack(win);await next()};
 const clean=()=>{
    assert.equal(barrier.busy(),false);
    assert.equal(barrier.sealed(),false);
    assert.equal(ipc.listenerCount('reading:switch-ready'),1);
    for(const win of wins)assert.deepEqual(win.webContents.eventNames(),[]);
 };
 return {wins,ack,wave,barrier,clean,get closes(){return closes}};
}

test('only matching acknowledgements from every original window allow the second pass and commit',async()=>{
 const t=fixture();
 const [first,second,last]=t.wins;
 const ready=t.barrier.prepare();
 await assert.rejects(t.barrier.prepare());
 const saved=first.messages[0];
 t.ack(first);
 t.ack(first);
 t.ack(second);
 t.ack(windowFixture(),true,saved);
 t.ack(last,true,{...saved,phase:'verify'});
 t.ack(last,true,{...saved,token:'old'});
 await next();
 assert.equal(first.messages.length,1);
 t.ack(last);
 await next();
 assert.equal(first.messages.at(-1).phase,'verify');
 t.ack(first,true,saved);
 t.ack(second);t.ack(last);
 assert.equal(t.barrier.sealed(),false);
 t.ack(first);
 const finish=await ready;
 assert.equal(t.barrier.sealed(),true);
 assert.equal(t.closes,0);
 let blocked=false;
 first.webContents.emit('before-input-event',{preventDefault:()=>{blocked=true}});
 assert.equal(blocked,true);
 finish(true);finish(true);finish(false);
 assert.equal(t.closes,1);
 assert.equal(t.barrier.busy(),true);
 await delay(55);
 assert.equal(first.webContents.reloads,1);
 t.clean();
});

test('failure during save or verify cancels all waiting windows without closing them',async()=>{
 for(const phase of ['save','verify']){
  const t=fixture();
  const ready=t.barrier.prepare();
  if(phase==='verify')await t.wave();
  t.ack(t.wins[1],false);
  await assert.rejects(ready);
  assert.ok(t.wins.every(win=>win.messages.at(-1).phase==='cancel'));
  assert.equal(t.closes,0);
  t.clean();
 }
});

test('timeout releases and a previous generation reply cannot satisfy a retry',async()=>{
 const t=fixture(2,80);
 const first=t.barrier.prepare();
 const old=t.wins[1].messages[0];
 t.ack(t.wins[0]);
 await assert.rejects(first);
 t.clean();
 const second=t.barrier.prepare();
 assert.notEqual(old.token,t.wins[0].messages.at(-1).token);
 t.ack(t.wins[1],true,old);
 t.ack(t.wins[0]);
 await next();
 assert.equal(t.wins[0].messages.at(-1).phase,'save');
 t.ack(t.wins[1]);
 await next(); await t.wave();
 (await second)(false);
 t.clean();
});

test('a not-ready, unavailable, reloading or crashed window is never counted as saved',async()=>{
 for(const event of ['destroyed','render-process-gone','did-start-loading']){
  const t=fixture();
  const ready=t.barrier.prepare();
  t.wins[1].webContents.emit(event);
  await assert.rejects(ready);
  t.clean();
 }
 for(const method of ['isLoadingMainFrame','isDestroyed','isCrashed']){
  const t=fixture();
  t.wins[1].webContents[method]=()=>true;
  await assert.rejects(t.barrier.prepare());
  assert.equal(t.closes,0);
  t.clean();
 }
});

test('a late new or replaced window and a failed IPC delivery veto switching',async()=>{
 for(const kind of ['added','replaced','delivery']){
   const t=fixture();
   if(kind==='delivery')t.wins[1].webContents.send=()=>{throw Error('gone')};
   const ready=t.barrier.prepare();
   if(kind!=='delivery'){
     for(const win of t.wins)t.ack(win);
     if(kind==='added')t.wins.push(windowFixture());
     else t.wins[1]=windowFixture();
   }
   await assert.rejects(ready);
   assert.equal(t.closes,0);
   t.clean();
 }
});

test('repeated target startup failure keeps source windows live and releases all listeners',async()=>{
 const t=fixture(24);
 for(let i=0;i<60;i++){
   const ready=t.barrier.prepare();
   await t.wave(); await t.wave();
   (await ready)(false);
   assert.equal(t.closes,0);
   assert.ok(t.wins.every(win=>win.messages.at(-1).phase==='cancel'));
   t.clean();
 }
});

test('snapshot restore reserves the same windows and only the requesting settings window is exempt',async()=>{
 const t=fixture();
 const [first,owner,last]=t.wins;
 const ready=t.barrier.prepareRestore(owner);
 await assert.rejects(t.barrier.prepare());
 assert.equal(first.messages[0].allowPreferences,false);
 assert.equal(owner.messages[0].allowPreferences,true);
 assert.equal(last.messages[0].allowPreferences,false);
 await t.wave();
 assert.ok(t.wins.every(win=>win.messages.at(-1).phase==='verify'));
 assert.equal(owner.messages.at(-1).allowPreferences,true);
 await t.wave();
 const lease=await ready;
 lease.assertValid();
 assert.equal(t.barrier.sealed(),true);
 assert.equal(t.closes,0);
 lease.cancel();
 lease.cancel();
 assert.throws(()=>lease.assertValid());
 assert.equal(t.closes,0);
 assert.equal(first.webContents.reloads,0);
 t.clean();
});

test('snapshot restore rejects refusal, a changed window set or reload after the acknowledgement',async()=>{
 const refused=fixture(2);
 const request=refused.barrier.prepareRestore(refused.wins[0]);
 refused.ack(refused.wins[1],false);
 await assert.rejects(request);
 refused.clean();
 for(const scenario of ['reload','new-window','not-owner']){
  const t=fixture(2);
  if(scenario==='not-owner'){
   await assert.rejects(t.barrier.prepareRestore(windowFixture()));
   t.clean();
   continue;
  }
  const ready=t.barrier.prepareRestore(t.wins[0]);
  await t.wave();await t.wave();
  const lease=await ready;
  if(scenario==='reload')t.wins[1].webContents.emit('did-start-loading');
  else t.wins.push(windowFixture());
  assert.throws(()=>lease.assertValid());
  lease.cancel();
  assert.equal(t.closes,0);
  t.clean();
 }
});
