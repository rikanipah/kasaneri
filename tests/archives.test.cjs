const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {createHash}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {openLibraryV48,archiveRoot,createArchive,watchArchives,versions,prune,due,retained,
 unpackArchive,compareArchive,writeBackupPackage,importLibraryAsNew,restoreSnapshot,Repository}=require('../dist/storage-test.cjs');

const day=86400000;
test('回溯替换失败时冲突和附件回收站原样退回，成功后同时切换',async t=>{
 const {replaceArchiveExtras}=require('../dist/storage-test.cjs');
 const root=fs.mkdtempSync(join(tmpdir(),'kn-version-extras-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
 const folder=join(root,'snapshot');
 const live={trash:join(root,'live','trash'),conflicts:join(root,'live','sync','conflicts')};
 const init=(base,text)=>{
 const assets=join(base,'trash','assets'),conflicts=join(base,'sync','conflicts');
 fs.mkdirSync(assets,{recursive:true});fs.mkdirSync(conflicts,{recursive:true});
 fs.writeFileSync(join(assets,'file'),text);
 fs.writeFileSync(join(assets,'manifest.json'),JSON.stringify([{trashName:'file',size:text.length,id:createHash('sha256').update(text).digest('hex')}]));
 fs.writeFileSync(join(conflicts,'content-history.jsonl'),text);
 };
 init(folder,'old');init(join(root,'live'),'new');
 const read=()=>[join(live.trash,'assets','file'),join(live.conflicts,'content-history.jsonl')].map(f=>fs.readFileSync(f,'utf8'));
 await assert.rejects(replaceArchiveExtras(folder,live,async()=>{throw Error('failed commit');}),/failed commit/);
 assert.deepEqual(read(),['new','new']);
 await replaceArchiveExtras(folder,live,async()=>{});
 assert.deepEqual(read(),['old','old']);
});
async function fixture(t){
 const root=fs.mkdtempSync(join(tmpdir(),'kn-archive-suite-'));
 const library=join(root,'source','library');
 const {repository:db}=await openLibraryV48(library,join(root,'upgrades'));
 t.after(()=>{
 if(db.db.isOpen)db.close();
 fs.rmSync(root,{recursive:true,force:true,maxRetries:4});
 });
 const id=db.create({parentId:db.ensureDefaultFolder(),kind:'cloze',title:'测试',content:'初稿',answer:'答案'}).node.id;
 function edit(content){
 db.save({id,content,answer:'答案',revision:db.getNode(id).revision});
 }
 return {root,library,db,id,edit};
}
test('日常自动存档按静止、持续操作、正常关闭判断，未改动不重复',async t=>{
 const {library,edit}=await fixture(t);
 assert.equal(due(300000,1,1),false);
 assert.equal(due(300001,1,1),true);
 assert.equal(due(1800001,1,1800000),true);
 const errors=[];
 const flush=()=>watchArchives(library,(_,error)=>errors.push(error))();
 await flush();
 await flush();
 assert.equal((await versions(archiveRoot(library))).length,1);
 edit('新版');
 await flush();
 assert.deepEqual(errors,[]);
 assert.equal((await versions(archiveRoot(library))).length,2);
 const now=Date.now();
 const rows=[['manual',12],['daily',0.1],['daily',0.2],['daily',2],['daily',2],['restore',2],['force',2],['upgrade',7],['upgrade',8]].map(([reason,d])=>({at:now-d*day,reason,paused:0}));
 assert.deepEqual(retained(rows,now),[rows[0],rows[1],rows[2],rows[3],rows[5],rows[6],rows[7]]);
});
test('连续重开并初始化默认文件夹不改变修订，编辑后关库仍补存',async t=>{
 const {StudyService}=require('../dist/storage-test.cjs');
 const {library,db,id}=await fixture(t);
 const flush=()=>watchArchives(library,(_,error)=>{throw error})();
 const daily=async()=>(await versions(archiveRoot(library))).filter(v=>v.reason==='daily').length;
 const revision=repo=>repo.query('SELECT revision FROM archive_revision WHERE id=1').get().revision;
 await StudyService.create(db);
 const initial=revision(db);
 db.close();
 await flush();
 assert.equal(await daily(),1);
 for(const edit of [false,false,true]){
 const repo=new Repository(library);
 try{
 repo.ensureDefaultFolder();
 await StudyService.create(repo);
 assert.equal(revision(repo),initial);
 if(edit){
 repo.save({id,content:'重开后编辑',answer:'答案',revision:repo.getNode(id).revision});
 assert.notEqual(revision(repo),initial);
 }
 }finally{repo.close()}
 await flush();
 assert.equal(await daily(),edit?2:1);
 }
});
test('默认和保留文件夹逐项修复并同步搜索，自定义或同名旧标题不反复写入',async t=>{
 const {db}=await fixture(t);
 const folder=db.ensureDefaultFolder();
 const recovered=db.ensureDefaultFolder(folder);
 assert.equal(recovered,'folder:recovered');
 const revision=()=>db.query('SELECT revision FROM archive_revision WHERE id=1').get().revision;
 db.setSetting('studySettings',{defaultFolderName:'指定名称'});
 for(const [id,other,position,title,exclude] of [
 [folder,recovered,-999999,'默认',undefined],[recovered,folder,0,'保留的卡片',folder]
 ]){
 const ensure=()=>assert.equal(db.ensureDefaultFolder(exclude),id);
 const verify=expected=>{
 const row=db.query('SELECT deleted_at,parent_id,position,title FROM nodes WHERE id=?').get(id);
 assert.deepEqual({...row},{deleted_at:null,parent_id:null,position,title:expected});
 assert.equal(db.query('SELECT title FROM nodes_substrings WHERE id=?').get(id).title,expected);
 const stable=revision();
 ensure();
 assert.equal(revision(),stable);
 };
 for(const old of ['   ','未归类']){
 db.query('UPDATE nodes SET title=? WHERE id=?').run(old,id);
 ensure();
 verify(title);
 }
 db.query('UPDATE nodes SET title=? WHERE id=?').run('自定义名称',id);
 for(const [field,value] of [['deleted_at',new Date().toISOString()],['parent_id',other],['position',42]]){
 db.query('UPDATE nodes SET '+field+'=? WHERE id=?').run(value,id);
 const before=revision();
 ensure();
 assert.notEqual(revision(),before);
 verify('自定义名称');
 }
 }
 db.setSetting('studySettings',{defaultFolderName:'未归类'});
 db.query('UPDATE nodes SET title=? WHERE id=?').run('未归类',folder);
 const before=revision();
 db.ensureDefaultFolder();
 assert.notEqual(revision(),before);
 assert.equal(db.getNode(folder).title,'默认');
 const stable=revision();db.ensureDefaultFolder();assert.equal(revision(),stable);
});
test('历史附件分块复用、独立导入和跨月剩余期限，回溯后仍可恢复其余版本',async t=>{
 const {root,library,db,id,edit}=await fixture(t);
 const bytes=Buffer.alloc(2*1024*1024,42);
 const hash=createHash('sha256').update(bytes).digest('hex');
 fs.mkdirSync(join(library,'assets'),{recursive:true});
 fs.writeFileSync(join(library,'assets',hash),bytes);
 db.registerAsset({id:hash,relativePath:hash,mime:'application/octet-stream',size:bytes.length,filename:'历史.bin'});
 edit('![[asset:'+hash+']]');
 const now=Date.now();
 const first=await createArchive(library,'manual',undefined,undefined,now-6*day);
 const auto=await createArchive(library,'restore',undefined,undefined,now-5*day);
 const chunks=v=>v.files.find(file=>file.path.endsWith(hash)).chunks;
 assert.deepEqual(chunks(first),chunks(auto));
 assert.equal(new Set(chunks(first)).size,1);
 edit('后稿');
 const third=await createArchive(library,'manual');
 const diff=await unpackArchive(library,first.id,folder=>compareArchive(library,join(folder,'library'),0));
 assert.ok(diff.rows.some(row=>row.group==='nodes'&&row.now.includes('后稿')&&row.then.includes(hash)));
 const file=await writeBackupPackage(library,'整库',root,()=>{});
 db.close();
 fs.renameSync(join(root,'source'),join(root,'gone'));
 const later=now+30*day;
 t.mock.method(Date,'now',()=>later);
 const {created}=await importLibraryAsNew(join(root,'state'),join(root,'data'),file);
 const live=join(created.path,'library');
 const dir=archiveRoot(live);
 const rows=await versions(dir);
 assert.equal(rows.length,3);
 assert.equal(rows.find(v=>v.id===auto.id).at,auto.at);
 assert.equal((await prune(dir,later+day)).length,3);
 for(const v of [first,third,auto]){
 await unpackArchive(live,v.id,async (folder,extras,version)=>{
 assert.equal(extras,false);
 assert.deepEqual(fs.readFileSync(join(folder,'library','assets',hash)),bytes);
 await restoreSnapshot(folder,live,async()=>{},undefined,undefined,version);
 });
 const repo=new Repository(live);
 try{assert.equal(repo.getNode(id).content,v===third?'后稿':'![[asset:'+hash+']]');}
 finally{repo.close();}
 }
 const branch=await createArchive(live,'manual');
 assert.equal(branch.parent,auto.id);
 assert.equal((await prune(dir,later+day,branch.id)).length,3);
 const expires=auto.at+7*day+rows.find(v=>v.id===auto.id).paused;
 assert.equal((await prune(dir,expires)).length,3);
 assert.equal((await prune(dir,expires+1)).length,3);
 assert.equal((await prune(dir,later+3*day,first.id)).length,2);
 await unpackArchive(live,third.id,async folder=>{
 const raw=new DatabaseSync(join(folder,'library','library.sqlite'),{readOnly:true});
 try{assert.equal(raw.prepare('SELECT content FROM nodes WHERE id=?').get(id).content,'后稿');}finally{raw.close();}
 });
});

test('发布存档失败只回收本轮新增的无引用块，保留旧版本与无关文件',async t=>{
 const {library,db,id,edit}=await fixture(t);
 const dir=archiveRoot(library),objects=join(dir,'objects');
 const first=await createArchive(library,'manual');
 const unknown=join(objects,'f'.repeat(64));
 fs.writeFileSync(unknown,'untouched',{flag:'wx'});
 const names=()=>fs.readdirSync(objects).sort();
 const before=names();
 const io=require('node:fs/promises'),write=io.writeFile;
 let intercepted=0;
 const mock=t.mock.method(io,'writeFile',async function(file,...args){
  if(require('node:path').dirname(file)===dir&&require('node:path').basename(file).startsWith('.pending-')){
   assert.ok(names().length>before.length);
   intercepted++;
   throw Object.assign(Error('TEST ENOSPC'),{code:'ENOSPC'});
  }
  return write(file,...args);
 });
 for(const reason of ['daily','restore','force']){
  edit(reason);
  await assert.rejects(createArchive(library,reason),{code:'ENOSPC'});
  assert.equal(db.getNode(id).content,reason);
  assert.deepEqual(names(),before);
 }
 mock.mock.restore();
 assert.equal(intercepted,3);
 assert.equal(fs.readFileSync(unknown,'utf8'),'untouched');
 assert.deepEqual((await versions(dir)).map(v=>v.id),[first.id]);
 await unpackArchive(library,first.id,async folder=>{
  const prior=new Repository(join(folder,'library'));
  try{assert.equal(prior.getNode(id).content,'初稿')}finally{prior.close()}
 });
 await createArchive(library,'force');
 assert.equal((await versions(dir)).length,2);
});
test('清单改名已落盘但回执失败时保留新版本的全部块',async t=>{
 const {library,edit}=await fixture(t);
 const dir=archiveRoot(library),io=require('node:fs/promises'),rename=io.rename;
 await createArchive(library,'manual');
 edit('新版本');
 const hook=t.mock.method(io,'rename',async function(from,to){
  await rename(from,to);
  if(require('node:path').dirname(to)===dir&&to.endsWith('.json'))throw Error('TEST lost reply');
 });
 await assert.rejects(createArchive(library,'restore'),/TEST lost reply/);
 hook.mock.restore();
 const rows=await versions(dir);
 assert.equal(rows.length,2);
 for(const v of rows)await unpackArchive(library,v.id,validate=>require('../dist/storage-test.cjs').validateSnapshot(validate));
});

test('连续回溯复用完全相同的回收站和冲突目录，内容差异和未知文件仍走原换库流程',async t=>{
 const {replaceArchiveExtras}=require('../dist/storage-test.cjs');
 const root=fs.mkdtempSync(join(tmpdir(),'kn-repeat-extras-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
 const folder=join(root,'snapshot'),base=join(root,'live');
 const live={trash:join(base,'trash'),conflicts:join(base,'sync','conflicts')};
 const assets=join(folder,'trash','assets'),conflicts=join(folder,'sync','conflicts');
 const resolved='2026-12-21T00-00-00Z_0123456789abcdef0123.json';
 const bytes=require('node:crypto').randomBytes(512*1024);
 fs.mkdirSync(assets,{recursive:true});
 fs.mkdirSync(join(conflicts,'resolved'),{recursive:true});
 fs.writeFileSync(join(assets,'file'),bytes);
 fs.writeFileSync(join(assets,'manifest.json'),JSON.stringify([{
  trashName:'file',size:bytes.length,id:createHash('sha256').update(bytes).digest('hex')
 }]));
 fs.writeFileSync(join(conflicts,'content-history.jsonl'),'{}\n');
 fs.writeFileSync(join(conflicts,'resolved',resolved),'{"v":1}');
 fs.cpSync(folder,base,{recursive:true});
 const prior=parent=>fs.readdirSync(parent).filter(n=>n.startsWith('.kn-previous-')).map(n=>join(parent,n));
 const counts=()=>[prior(live.trash).length,prior(join(base,'sync')).length];
 let commits=0;
 const restore=()=>replaceArchiveExtras(folder,live,async()=>{commits++});
 await restore();await restore();
 assert.equal(commits,2);
 assert.deepEqual(counts(),[0,0]);
 const edited=join(live.conflicts,'resolved',resolved);
 fs.writeFileSync(edited,'{"v":2}');
 await assert.rejects(replaceArchiveExtras(folder,live,async()=>{throw Error('stop');}),/stop/);
 assert.equal(fs.readFileSync(edited,'utf8'),'{"v":2}');
 assert.deepEqual(counts(),[0,0]);
 await restore();
 assert.deepEqual(counts(),[0,1]);
 assert.equal(fs.readFileSync(edited,'utf8'),'{"v":1}');
 assert.equal(fs.readFileSync(join(prior(join(base,'sync'))[0],'resolved',resolved),'utf8'),'{"v":2}');
 const extra=join(live.trash,'assets','private.txt');
 fs.writeFileSync(extra,'保留');
 await restore();
 assert.deepEqual(counts(),[1,1]);
 assert.equal(fs.readFileSync(join(prior(live.trash)[0],'private.txt'),'utf8'),'保留');
 const current=join(live.trash,'assets','file'),changed=Buffer.from(bytes);
 changed[changed.length-1]^=1;
 fs.writeFileSync(current,changed);
 await restore();
 assert.deepEqual(counts(),[2,1]);
 assert.deepEqual(fs.readFileSync(current),bytes);
 assert.ok(prior(live.trash).some(dir=>fs.readFileSync(join(dir,'file')).equals(changed)));
 await restore();
 assert.deepEqual(counts(),[2,1]);
 const linked=join(root,'outside.bin');
 fs.linkSync(current,linked);
 await restore();
 assert.deepEqual(counts(),[3,1]);
 assert.equal(fs.statSync(current).nlink,1);
 assert.deepEqual(fs.readFileSync(linked),bytes);
});

test('同盘回溯仅移用一次性解包附件，提交失败后可重新解包，跨盘与普通来源保留原件',async t=>{
 const {replaceArchiveExtras}=require('../dist/storage-test.cjs');
 const root=fs.mkdtempSync(join(tmpdir(),'kn-mixed-trash-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
 const library=join(root,'library'),live={trash:join(root,'trash'),conflicts:join(root,'conflicts')};
 const {repository:db}=await openLibraryV48(library,join(root,'upgrades'));
 db.close();
 const assets=join(live.trash,'assets'),manifest=join(assets,'manifest.json');
 fs.mkdirSync(assets,{recursive:true});
 const bytes=require('node:crypto').randomBytes(512*1024);
 const row=(trashName,data)=>({trashName,size:data.length,id:createHash('sha256').update(data).digest('hex')});
 const big=row('big.bin',bytes),small=row('more.bin',Buffer.from('x'));
 const save=rows=>fs.writeFileSync(manifest,JSON.stringify(rows));
 fs.writeFileSync(join(assets,big.trashName),bytes);
 save([big]);
 const prior=await createArchive(library,'manual',live);
 fs.writeFileSync(join(assets,small.trashName),'x');
 save([big,small]);
 const current=await createArchive(library,'manual',live);
 const temp={...live,consumeUnpackedTrash:true};
 const source=folder=>join(folder,'trash','assets',big.trashName);
 await unpackArchive(library,prior.id,async folder=>{
  await assert.rejects(replaceArchiveExtras(folder,temp,async()=>{
   assert.equal(fs.existsSync(source(folder)),false);
   throw Error('commit stopped');
  }),/commit stopped/);
 });
 assert.deepEqual(JSON.parse(fs.readFileSync(manifest)),[big,small]);
 assert.equal(fs.readFileSync(join(assets,small.trashName),'utf8'),'x');
 await unpackArchive(library,prior.id,async folder=>{
  const io=require('node:fs/promises'),rename=io.rename;
  let attempts=0;
  const hook=t.mock.method(io,'rename',async (from,to)=>{
   if(from===source(folder)){attempts++;throw Object.assign(Error('cross-device'),{code:'EXDEV'})}
   return rename(from,to);
  });
  try{await replaceArchiveExtras(folder,temp,async()=>{});}finally{hook.mock.restore();}
  assert.equal(attempts,1);
  assert.deepEqual(fs.readFileSync(source(folder)),bytes);
 });
 assert.deepEqual(JSON.parse(fs.readFileSync(manifest)),[big]);
 await unpackArchive(library,current.id,async folder=>{
  await replaceArchiveExtras(folder,live,async()=>{});
  assert.deepEqual(fs.readFileSync(source(folder)),bytes);
 });
 await unpackArchive(library,prior.id,async folder=>{
  await restoreSnapshot(folder,library,async()=>{},undefined,temp);
  assert.equal(fs.existsSync(source(folder)),false);
 });
 assert.deepEqual(JSON.parse(fs.readFileSync(manifest)),[big]);
 assert.deepEqual(fs.readFileSync(join(assets,big.trashName)),bytes);
 await unpackArchive(library,current.id,async folder=>assert.deepEqual(fs.readFileSync(source(folder)),bytes));
});

test('日常存档按 UTC 分界取最后一份，24 小时和 7 天使用实际经过时间',()=>{
 const now=Date.UTC(2026,5,12,12);
 const row=(at,reason='daily',paused=0)=>({at,reason,paused});
 const before=row(Date.UTC(2026,5,10,3,59)),after=row(Date.UTC(2026,5,10,4));
 const earlier=row(before.at-60000);
 assert.deepEqual(retained([after,before,earlier],now,240),[after,before]);
 assert.deepEqual(retained([after,before,earlier],now),[after]);
 assert.deepEqual(retained([after,before,earlier],now,239),[after,earlier]);
 const exact=row(now-day),older=row(now-day-1);
 assert.deepEqual(retained([exact,older],now),[exact,older]);
 const last=row(now-7*day),expired=row(last.at-1,'restore');
 const paused=row(expired.at,'force',1);
 assert.deepEqual(retained([last,expired,paused],now),[last,expired,paused]);
 const mixed=[row(now-day,'force'),row(now-8*day,'manual'),row(now-9*day,'upgrade'),row(now-10*day,'restore'),row(now-11*day,'force')];
 assert.deepEqual(retained(mixed,now),mixed.slice(0,4));
});
test('存档分界独立于学习日，整库包和实际清理采用相同规则',async t=>{
 const {root,library,db,edit,id}=await fixture(t);
 const now=Date.UTC(2026,5,12,12);
 t.mock.method(Date,'now',()=>now);
 db.setSetting('studySettings',{dayStartHour:0});
 db.setSetting('archiveDayStartMinutes',240);
 const at=Date.UTC(2026,5,10,4);
 const save=async(text,time)=>{
  edit(text);
  return createArchive(library,'daily',undefined,undefined,time);
 };
 const a=await save('前一天',at-60000),b=await save('当天',at);
 const flush=()=>watchArchives(library,(_,err)=>{throw err})();
 await flush();
 const rows=async dir=>(await versions(archiveRoot(dir))).filter(v=>v.reason==='daily'&&v.at<=at).map(v=>v.id);
 assert.deepEqual(await rows(library),[b.id,a.id]);
 db.setSetting('archiveDayStartMinutes',0);
 const file=await writeBackupPackage(library,'分界',root,()=>{});
 const {created}=await importLibraryAsNew(join(root,'state'),join(root,'target'),file);
 assert.deepEqual(await rows(join(created.path,'library')),[b.id]);
 await flush();
 assert.deepEqual(await rows(library),[b.id]);
 db.close();
 await unpackArchive(library,b.id,async folder=>{
  const raw=new DatabaseSync(join(folder,'library','library.sqlite'),{readOnly:true});
  try{assert.equal(raw.prepare('SELECT content FROM nodes WHERE id=?').get(id).content,'当天');}finally{raw.close()}
  await restoreSnapshot(folder,library,async()=>{});
  const restored=new Repository(library);
  try{assert.equal(restored.getSetting('archiveDayStartMinutes'),0);}finally{restored.close()}
 });
});

test('夏令时切换前后按本地凌晨四点分组，存档寿命仍按毫秒计',()=>{
 const script=`
  const assert=require('node:assert/strict');
  const {retained}=require('./dist/storage-test.cjs');
  const row=at=>({at,reason:'daily',paused:0});
  for(const month of [2,10]){
   const day=month===2?8:1;
   const now=Date.UTC(2026,month,day+2,12);
   const a=row(Date.UTC(2026,month,day,3,59));
   const b=row(Date.UTC(2026,month,day,4));
   const c=row(Date.UTC(2026,month,day-1,23,59));
   assert.notEqual(new Date(now).getTimezoneOffset(),new Date(c.at).getTimezoneOffset());
   assert.deepEqual(retained([b,a,c],now,240),[b,a]);
   assert.deepEqual(retained([b,a,c],now),[b,c]);
   assert.deepEqual(retained([c],c.at+604800000),[c]);
   assert.deepEqual(retained([c],c.at+604800001),[]);
  }
 `;
 const result=require('node:child_process').spawnSync(process.execPath,['-e',script],{
  env:{...process.env,TZ:'America/New_York'},encoding:'utf8',timeout:30000
 });
 assert.equal(result.status,0,result.stderr);
});
test('整库对比独立分页、保留总计、区分回溯方向，查看不清理其他版本',async t=>{
 const {library,db,edit,id}=await fixture(t);
 const auto=await createArchive(library,'daily');
 const manual=await createArchive(library,'manual');
 edit('修改后的正文');
 const parentId=db.ensureDefaultFolder();
 for(let i=0;i<31;i++)db.create({parentId,kind:'cloze',title:'新卡'+i,content:'正文',answer:'答案'});
 db.setSetting('studySettings',{defaultFolderName:'对比测试'});
 t.mock.method(Date,'now',()=>auto.at+8*day);
 await unpackArchive(library,manual.id,async path=>{
  const diff=(offset,group)=>compareArchive(library,join(path,'library'),offset,group);
  const first=diff(0,'nodes'),last=diff(30,'nodes'),settings=diff(0,'settings');
  assert.equal(first.rows.length,30);
  assert.equal(last.rows.length,2);
  assert.equal(first.total,diff(0).total);
  assert.deepEqual(first.counts,settings.counts);
  const rows=[...first.rows,...last.rows];
  assert.equal(new Set(rows.map(row=>row.key)).size,32);
  assert.ok(rows.every(row=>row.group==='nodes'&&row.change===(row.key===id?'modify':'remove')));
  const reverse=compareArchive(join(path,'library'),library,0,'nodes');
  assert.ok(reverse.rows.some(row=>row.change==='add'));
  assert.ok(reverse.rows.every(row=>row.change===(row.key===id?'modify':'add')));
  assert.equal(settings.rows.length,1);
  assert.equal(settings.rows[0].group,'settings');
  assert.deepEqual(diff(60,'nodes').rows,[]);
  assert.throws(()=>diff(0,'unknown'));
 });
 assert.ok((await versions(archiveRoot(library))).some(v=>v.id===auto.id));
});
test('排程恢复原状仍显示卡名、评分及撤销，旧版只有评分时两侧保留上下文',async t=>{
 const {library,db,id}=await fixture(t);
 let now=Date.now()+10000;
 const study=await require('../dist/storage-test.cjs').StudyService.create(db,()=>now);
 study.register(id);study.setEnabled(id,true);
 const snap=study.start(null,'cards');
 const initial=await createArchive(library,'manual');
 const before=db.query('SELECT due_at,reps,stage FROM review_cards WHERE node_id=?').get(id);
 study.grade({sessionId:snap.sessionId,token:snap.item.token,revision:snap.item.revision,rating:3});
 const rated=await createArchive(library,'manual');
 now+=60000;
 study.undo();
 assert.deepEqual(db.query('SELECT due_at,reps,stage FROM review_cards WHERE node_id=?').get(id),before);
 const dest=db.create({kind:'folder',parentId:null,title:'新目录'}).node;
 const linked=db.create({kind:'topic',parentId:dest.id,title:'相关资料'}).node;
 db.save({id,content:'改稿',answer:'新答案',revision:db.getNode(id).revision});
 db.move(id,dest.id);
 new (require('../dist/storage-test.cjs').CardRelations)(db).addRelated(id,linked.id);
 await unpackArchive(library,initial.id,async path=>{
  const old=join(path,'library');
  const card=compareArchive(library,old,0,'nodes').rows.find(row=>row.key===id);
  const fields=Object.fromEntries(card.fields.map(x=>[x.field,x]));
  assert.equal(fields.content.then,'初稿');
  assert.equal(fields.content.now,'改稿');
  assert.equal(fields.answer.then,'答案');
  assert.equal(fields.answer.now,'新答案');
  assert.match(fields.parent_id.now,/新目录/);
  assert.doesNotMatch(fields.parent_id.then,/新目录/);
  const rel=compareArchive(library,old,0,'card_relations').rows.find(x=>x.key.includes(linked.id));
  assert.ok(rel.currentName.includes(card.currentName));
  assert.match(rel.currentName,/相关资料/);
  assert.equal(rel.change,'remove');
 });
 const diff=version=>unpackArchive(library,version.id,async path=>compareArchive(library,join(path,'library'),0,'review_log'));
 const [row]=(await diff(initial)).rows;
 const [undo]=(await diff(rated)).rows;
 assert.equal(row.currentName,db.getNode(id).title);
 assert.ok(row.currentName);
 assert.equal(row.currentEvent.action,'3');
 assert.equal(row.currentEvent.at,now-60000);
 assert.equal(row.currentEvent.undone,now);
 assert.ok(row.currentEvent.dueBefore && row.currentEvent.dueAfter);
 assert.equal(row.priorEvent,undefined);
 assert.equal(undo.change,'modify');
 assert.ok(undo.priorName);
 assert.deepEqual(undo.currentEvent,row.currentEvent);
 assert.deepEqual(undo.priorEvent,{...row.currentEvent,undone:null});
});

function putArchiveAsset(library,db,filename){
 const bytes=Buffer.from('archive:'+filename);
 const hash=createHash('sha256').update(bytes).digest('hex');
 fs.mkdirSync(join(library,'assets'),{recursive:true});
 fs.writeFileSync(join(library,'assets',hash),bytes);
 db.registerAsset({id:hash,relativePath:hash,mime:'application/octet-stream',size:bytes.length,filename});
 return {hash,bytes,ref:'![[asset:'+hash+']]'};
}

test('学习设置按键计数与翻页，保留空值与缺失的区别，忽略对象键序及本机偏好',async t=>{
 const {library,db}=await fixture(t);
 const fixed={laterFolders:{a:1,b:2},learningSteps:['1m','10m']};
 db.setSetting('studySettings',{...fixed,newPerDay:null,reviewPerDay:0,desiredRetention:0.9});
 const base=await createArchive(library,'manual');
 db.setSetting('studySettings',{learningSteps:fixed.learningSteps,laterFolders:{b:2,a:1},newPerDay:0,readingPerDay:null,desiredRetention:0.95});
 db.setSetting('archiveDayStartMinutes',375);
 await unpackArchive(library,base.id,async path=>{
  const old=join(path,'library');
  const diff=compareArchive(library,old,0,'settings');
  assert.equal(diff.counts.settings,4);
  assert.deepEqual(diff.rows.map(x=>[x.key,x.now,x.then,x.change]),[
   ['desiredRetention','0.95','0.9','modify'],['newPerDay','0','null','modify'],
   ['readingPerDay','null','—','remove'],['reviewPerDay','—','0','add']]);
  const many=Object.fromEntries(Array.from({length:34},(_,i)=>['extra'+i,i]));
  db.setSetting('studySettings',many);
  const pages=[0,30].flatMap(offset=>compareArchive(library,old,offset,'settings').rows);
  assert.equal(new Set(pages.map(x=>x.key)).size,39);
  assert.equal(pages.length,39);
  assert.equal(compareArchive(library,old,30).rows.length,9);
  db.setSetting('studySettings',{reviewPerDay:0,desiredRetention:0.9,newPerDay:null,learningSteps:fixed.learningSteps,laterFolders:{b:2,a:1}});
  assert.equal(compareArchive(library,old,0).total,0);
 });
});

test('附件仍存在时替换卡片引用，左右列出文件名、卡名和回溯方向，不误报删文件',async t=>{
 const {library,db,id,edit}=await fixture(t);
 const old=putArchiveAsset(library,db,'原文件.bin'),next=putArchiveAsset(library,db,'新文件.bin');
 edit(old.ref);
 const first=await createArchive(library,'manual');
 edit(next.ref);
 await unpackArchive(library,first.id,async path=>{
  const diff=compareArchive(library,join(path,'library'),0,'node_assets');
  assert.equal(diff.counts.assets,undefined);
  assert.equal(diff.counts.node_assets,2);
  const added=diff.rows.find(x=>x.change==='add'),removed=diff.rows.find(x=>x.change==='remove');
  assert.ok(added.priorName.includes('原文件.bin'));
  assert.ok(removed.currentName.includes('新文件.bin'));
  assert.ok(removed.currentName.includes(db.getNode(id).title));
  assert.equal(added.currentName,'');
  assert.equal(removed.priorName,'');
 });
 assert.equal(db.getNode(id).content,next.ref);
});

test('日末写满保留最后成功存档，按日清理后逐份恢复正文、附件、评分和撤销',async t=>{
 const {library,db,id,edit}=await fixture(t);
 const clock=new Date();clock.setDate(clock.getDate()+5);clock.setHours(12,0,0,0);const now=clock.getTime();
 t.mock.method(Date,'now',()=>now);
 let at=now-3*day;
 const study=await require('../dist/storage-test.cjs').StudyService.create(db,()=>at);
 study.register(id);study.setEnabled(id,true);
 const dir=archiveRoot(library),expected=[];
 async function keep(reason,text){
  const asset=putArchiveAsset(library,db,text+'.bin');
  const content=text+' '+asset.ref;
  edit(content);
  const v=await createArchive(library,reason,undefined,undefined,at);
  const history=db.query('SELECT event_id,rating,reviewed_at,undone_at FROM review_log WHERE node_id=?').all(id);
  expected.push({v,content,asset,history});
  at+=60000;
 }
 await createArchive(library,'daily',undefined,undefined,at-60000);
 await keep('manual','手动');
 const snap=study.start(null,'cards');
 study.grade({sessionId:snap.sessionId,token:snap.item.token,revision:snap.item.revision,rating:3});
 await keep('daily','当天最后成功');
 assert.equal(expected[1].history[0].rating,3);
 edit('未能存档');
 const io=require('node:fs/promises'),write=io.writeFile;
 const mock=t.mock.method(io,'writeFile',async function(file,...args){
  if(require('node:path').dirname(file)===dir&&require('node:path').basename(file).startsWith('.pending-'))throw Object.assign(Error('TEST ENOSPC'),{code:'ENOSPC'});
  return write(file,...args);
 });
 await assert.rejects(createArchive(library,'daily',undefined,undefined,at),{code:'ENOSPC'});
 mock.mock.restore();
 assert.equal(db.getNode(id).content,'未能存档');
 study.undo();
 for(const reason of ['force','force','restore','upgrade'])await keep(reason,reason+at);
 assert.ok(expected[2].history[0].undone_at);
 at=now-600000;
 await keep('daily','最近一');
 await keep('daily','最近二');
 db.close();
 const kept=await prune(dir,now);
 assert.deepEqual(kept.map(v=>[v.id,v.reason]),expected.map(({v})=>[v.id,v.reason]).reverse());
 for(const {v,content,asset,history} of expected){
  await unpackArchive(library,v.id,async (path,extras,version)=>{
   await restoreSnapshot(path,library,async()=>{},undefined,undefined,version);
  });
  const live=new Repository(library);
  try{
   assert.equal(live.getNode(id).content,content);
   assert.deepEqual(fs.readFileSync(join(library,'assets',asset.hash)),asset.bytes);
   assert.deepEqual(live.query('SELECT asset_id FROM node_assets WHERE node_id=?').all(id).map(x=>x.asset_id),[asset.hash]);
   assert.deepEqual(live.query('SELECT event_id,rating,reviewed_at,undone_at FROM review_log WHERE node_id=?').all(id),history);
  }finally{live.close()}
 }
});
test('牌组独立参数按字段展示，附件新增能核对文件名、类型与字节数',async t=>{
 const {library,db}=await fixture(t);
 const deck='review-deck:test-archive';
 db.query("INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at) VALUES(?,NULL,'化学',1,1,1)").run(deck);
 const save=value=>db.query("INSERT OR REPLACE INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)").run(deck,JSON.stringify(value),Date.now());
 save({desiredRetention:0.85,newPerDay:10,maximumInterval:300});
 const first=await createArchive(library,'manual');
 save({newPerDay:0,maximumInterval:300,readingPerDay:null});
 const asset=putArchiveAsset(library,db,'实验记录.bin');
 await unpackArchive(library,first.id,async path=>{
  const old=join(path,'library');
  const [deckRow]=compareArchive(library,old,0,'deck_settings').rows;
  assert.equal(deckRow.currentName,'化学');
  assert.equal(deckRow.priorName,'化学');
  assert.deepEqual(deckRow.fields,[{field:'desiredRetention',now:'—',then:'0.85'},{field:'newPerDay',now:'0',then:'10'},{field:'readingPerDay',now:'null',then:'—'}]);
  const [row]=compareArchive(library,old,0,'assets').rows;
  assert.equal(row.change,'remove');
  const fields=Object.fromEntries(row.fields.map(item=>[item.field,item.now]));
  assert.equal(fields.filename,'实验记录.bin');
  assert.equal(fields.size,String(asset.bytes.length));
  assert.equal(fields.mime,'application/octet-stream');
 });
});
test('回到 A 新建 D 后重开，交叉恢复 B、D、C、A 和回溯前版本，关系排程历史附件互不覆盖',async t=>{
 const {library,db,id}=await fixture(t);
 const {StudyService,CardRelations}=require('../dist/storage-test.cjs');
 let live=db,clock=Date.now()+60000;
 try{
 const state=()=>({
  content:live.getNode(id).content,
  relations:live.query('SELECT parent_id,child_id,kind FROM card_relations WHERE parent_id=? OR child_id=? ORDER BY parent_id,child_id,kind').all(id,id),
  schedule:live.query('SELECT due_at,stage,reps,lapses,stability,difficulty FROM review_cards WHERE node_id=?').get(id),
  history:live.query('SELECT event_id,reviewed_at,rating,undone_at FROM review_log WHERE node_id=? ORDER BY event_id').all(id),
  assets:live.query('SELECT asset_id FROM node_assets WHERE node_id=?').all(id).map(x=>x.asset_id)
 });
 const service=async()=>StudyService.create(live,()=>clock);
 const study=await service();
 study.register(id);study.setEnabled(id,true);
 async function save(label,reason='manual'){
  const asset=putArchiveAsset(library,live,label+'.bin');
  live.save({id,content:label+' '+asset.ref,answer:'答案',revision:live.getNode(id).revision});
  const other=live.create({parentId:live.ensureDefaultFolder(),kind:'topic',title:'关系'+label}).node;
  new CardRelations(live).addRelated(id,other.id);
  const expected=state();
  const version=await createArchive(library,reason);
  return {version,asset,expected};
 }
 async function back({version,asset,expected}){
  live.close();
  await unpackArchive(library,version.id,async (folder,extras,v)=>restoreSnapshot(folder,library,async()=>{},undefined,undefined,v));
  live=new Repository(library);
  assert.deepEqual(state(),expected);
  assert.deepEqual(fs.readFileSync(join(library,'assets',asset.hash)),asset.bytes);
 }
 function grade(session,rating){
  clock+=10000;
  const snap=session.start(null,'cards');
  session.grade({sessionId:snap.sessionId,token:snap.item.token,revision:snap.item.revision,rating});
 }
 const a=await save('A');
 grade(study,3);
 const b=await save('B');
 clock+=60000;
 study.undo();
 const c=await save('C');
 const prior=await save('回溯前','restore');
 await back(a);
 grade(await service(),4);
 const d=await save('D');
 assert.equal(d.version.parent,a.version.id);
 assert.equal(b.expected.history[0].rating,3);
 assert.ok(c.expected.history[0].undone_at);
 assert.equal(d.expected.history[0].rating,4);
 live.close();live=new Repository(library);
 for(const item of [b,d,c,a,prior])await back(item);
 const ids=(await versions(archiveRoot(library))).map(v=>v.id);
 assert.deepEqual(ids.sort(),[a,b,c,d,prior].map(x=>x.version.id).sort());
 }finally{if(live.db.isOpen)live.close()}
});


test('连续回溯与强制换库回收已归档重复大附件和失效分发包，保留未知个人文件与硬链接', async t => {
  const { randomBytes } = require('node:crypto');
  const { distributeRestore, pruneArchivedSwap } = require('../dist/storage-test.cjs');
  const { root, library, db, edit, id } = await fixture(t);
  const trash = join(root, 'trash');
  const conflicts = join(root, 'sync', 'conflicts');
  const locations = { trash, conflicts };
  const sharedId = '11111111-1111-4111-8111-111111111111';

  const big = randomBytes(4 * 1024 * 1024);
  const bigHash = require('node:crypto').createHash('sha256').update(big).digest('hex');
  const bigRel = `${bigHash.slice(0, 2)}/${bigHash}/lecture.bin`;
  fs.mkdirSync(join(library, 'assets', bigHash.slice(0, 2), bigHash), { recursive: true });
  fs.writeFileSync(join(library, 'assets', ...bigRel.split('/')), big);
  db.registerAsset({
    id: bigHash,
    filename: 'lecture.bin',
    mime: 'application/octet-stream',
    size: big.length,
    relativePath: bigRel,
  });
  edit('基线 ![[asset:' + bigHash + ']]');

  const trashBytes = randomBytes(2 * 1024 * 1024);
  const trashHash = require('node:crypto').createHash('sha256').update(trashBytes).digest('hex');
  fs.mkdirSync(join(trash, 'assets'), { recursive: true });
  fs.writeFileSync(join(trash, 'assets', 'large.bin'), trashBytes);
  fs.writeFileSync(
    join(trash, 'assets', 'manifest.json'),
    JSON.stringify([{ id: trashHash, trashName: 'large.bin', size: trashBytes.length }]),
  );
  fs.mkdirSync(conflicts, { recursive: true });
  fs.writeFileSync(join(conflicts, 'content-history.jsonl'), '{"v":1}\n');

  const base = await createArchive(library, 'manual', locations);
  edit('一改 ![[asset:' + bigHash + ']]');
  const extraBytes = Buffer.from('small-extra');
  const extraHash = require('node:crypto').createHash('sha256').update(extraBytes).digest('hex');
  fs.writeFileSync(join(trash, 'assets', 'extra.bin'), extraBytes);
  fs.writeFileSync(
    join(trash, 'assets', 'manifest.json'),
    JSON.stringify([
      { id: trashHash, trashName: 'large.bin', size: trashBytes.length },
      { id: extraHash, trashName: 'extra.bin', size: extraBytes.length },
    ]),
  );
  fs.writeFileSync(join(conflicts, 'content-history.jsonl'), '{"v":2}\n');
  db.close();

  // 第 1 次回溯（无未知文件）：换出目录与 .kn-previous-* 全部被回收，不留重复副本
  const prev1 = await unpackArchive(library, base.id, async (folder, _extras, version) =>
    restoreSnapshot(
      folder,
      library,
      async () => createArchive(library, 'restore', locations),
      distributeRestore(sharedId),
      { ...locations, consumeUnpackedTrash: true },
      version,
    ),
  );
  assert.equal(fs.existsSync(prev1), false);
  assert.deepEqual(fs.readdirSync(root).filter(n => n.startsWith('import-backup-')), []);
  assert.deepEqual(fs.readdirSync(trash).filter(n => n.startsWith('.kn-previous-')), []);
  assert.deepEqual(fs.readdirSync(join(root, 'sync')).filter(n => n.startsWith('.kn-previous-')), []);
  assert.ok(fs.existsSync(join(library, 'recovery.zip')));

  // 第 2 次回溯（含个人文件、未知冲突文件、硬链接，且 live 上已有第 1 次生成的 recovery.zip）
  const live2 = new Repository(library, trash);
  live2.save({ id, revision: live2.getNode(id).revision, content: '二改 ![[asset:' + bigHash + ']]', answer: '答案' });
  live2.close();
  fs.writeFileSync(join(library, 'personal.txt'), '用户自带笔记');
  fs.writeFileSync(join(trash, 'assets', 'private.txt'), '未知回收站文件');
  fs.writeFileSync(join(conflicts, 'content-history.jsonl'), '{"v":3}\n');
  fs.writeFileSync(join(conflicts, 'private.json'), '{"user":true}');
  const externalLink = join(root, 'outside-link.bin');
  fs.writeFileSync(join(trash, 'assets', 'linked.bin'), Buffer.from('hard-linked'));
  fs.linkSync(join(trash, 'assets', 'linked.bin'), externalLink);

  let savedBefore2;
  const prev2 = await unpackArchive(library, base.id, async (folder, _extras, version) =>
    restoreSnapshot(
      folder,
      library,
      async () => {
        savedBefore2 = await createArchive(library, 'restore', locations);
        return savedBefore2;
      },
      distributeRestore(sharedId),
      { ...locations, consumeUnpackedTrash: true },
      version,
    ),
  );

  // prev2 只剩 personal.txt：大附件、旧库和已失效的 recovery.zip 均已回收
  assert.equal(fs.readFileSync(join(prev2, 'personal.txt'), 'utf8'), '用户自带笔记');
  assert.deepEqual(fs.readdirSync(prev2), ['personal.txt']);
  assert.equal(fs.existsSync(join(prev2, 'assets')), false);
  assert.equal(fs.existsSync(join(prev2, 'recovery.zip')), false);

  // trash 的 .kn-previous-* 回收了已归档的 2 MiB large.bin，完整保留 private.txt 和硬链接 linked.bin
  const trashPrev = fs.readdirSync(trash).filter(n => n.startsWith('.kn-previous-'));
  assert.equal(trashPrev.length, 1);
  assert.equal(fs.existsSync(join(trash, trashPrev[0], 'large.bin')), false);
  assert.equal(fs.readFileSync(join(trash, trashPrev[0], 'private.txt'), 'utf8'), '未知回收站文件');
  assert.equal(fs.readFileSync(join(trash, trashPrev[0], 'linked.bin'), 'utf8'), 'hard-linked');

  // sync 的 .kn-previous-* 回收了已归档的 content-history.jsonl，完整保留 private.json
  const syncPrev = fs.readdirSync(join(root, 'sync')).filter(n => n.startsWith('.kn-previous-'));
  assert.equal(syncPrev.length, 1);
  assert.equal(fs.existsSync(join(root, 'sync', syncPrev[0], 'content-history.jsonl')), false);
  assert.equal(fs.readFileSync(join(root, 'sync', syncPrev[0], 'private.json'), 'utf8'), '{"user":true}');

  // 操作前存档仍可完整解包还原二改正文、大附件与冲突历史
  await unpackArchive(library, savedBefore2.id, async folder => {
    const check = new Repository(join(folder, 'library'));
    try {
      assert.equal(check.getNode(id).content, '二改 ![[asset:' + bigHash + ']]');
    } finally {
      check.close();
    }
    assert.deepEqual(fs.readFileSync(join(folder, 'library', 'assets', ...bigRel.split('/'))), big);
    assert.deepEqual(fs.readFileSync(join(folder, 'trash', 'assets', 'large.bin')), trashBytes);
    assert.equal(fs.readFileSync(join(folder, 'sync', 'conflicts', 'content-history.jsonl'), 'utf8'), '{"v":3}\n');
  });

  // 存档对象块缺失时中止回收，已归档的大附件与旧文件均保持原样
  const fakePrev = join(root, 'fake-prev');
  fs.mkdirSync(join(fakePrev, 'assets', bigHash.slice(0, 2), bigHash), { recursive: true });
  fs.writeFileSync(join(fakePrev, 'assets', ...bigRel.split('/')), big);
  const objects = join(archiveRoot(library), 'objects');
  const victim = savedBefore2.files.find(f => f.path.includes('lecture.bin')).chunks[0];
  const backupChunk = fs.readFileSync(join(objects, victim));
  fs.unlinkSync(join(objects, victim));
  try {
    await pruneArchivedSwap({
      archiveDir: archiveRoot(library),
      versionId: savedBefore2.id,
      live: library,
      previous: fakePrev,
    });
    assert.deepEqual(fs.readFileSync(join(fakePrev, 'assets', ...bigRel.split('/'))), big);
  } finally {
    fs.writeFileSync(join(objects, victim), backupChunk);
  }
});

test('本库自动存档天数和操作前保底份数分别生效',()=>{
 const now=Date.now(),rows=['manual','daily','restore','upgrade','force','restore'].map((reason,i)=>({reason,at:now-(9+i)*day,paused:0}));
 assert.deepEqual(retained(rows,now,{start:240,days:10,count:2}),rows.slice(0,4));
 assert.deepEqual(retained(rows,now,{start:240,days:1,count:1}),[rows[0],rows[2]]);
 assert.deepEqual(retained(rows,now,{start:240,days:20,count:1}),rows);
});
