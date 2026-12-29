const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createRequire}=require('node:module');
const local=createRequire(path.resolve('package.json'));
const {openLibraryV48,StudyService}=local('./dist/storage-test.cjs');
const api=local('esbuild').build({
  stdin:{contents:"export {WORKER_ACTION_HANDLERS as handlers} from './src/worker/handlers';export {exchangeReadingPoints as exchange} from './src/sync/content-sync';export {WorkspaceEditor} from './src/ui/workspace/workspace-editor';",resolveDir:process.cwd()},
  bundle:true,platform:'node',format:'cjs',write:false,external:['electron','sharp'],loader:{'.md':'text'},
  plugins:[{name:'editor-view-stub',setup(b){
    b.onResolve({filter:/^\.\.\/primitives$/},a=>(a.importer.endsWith('workspace-editor.ts')||a.importer.endsWith('reading-point-saves.ts'))?{path:path.resolve('src/ui/primitives/draft.ts')}:undefined);
    b.onLoad({filter:/ui[\\/]editor[\\/]index\.ts$/},a=>({resolveDir:path.dirname(a.path),contents:
      "export * from './reading-point-store';export class ReadingEditor { constructor(host,options){this.options=options;this.points=options.readingPoints} listReadingPoints(){return this.points} flushPendingChange(){} destroy(){} anchorRangesForSave(){return []} } export const holdEditorWrites=()=>{},hasPendingEditorInput=()=>false;"}));
  }}]
}).then(({outputFiles})=>{
  const mod={exports:{}};
  new Function('require','module','exports','__dirname','__filename','document',outputFiles[0].text)(local,mod,mod.exports,process.cwd(),__filename,{createElement:element});
  return mod.exports;
});
function element(){return {children:[],dataset:{},remove(){},append(child){this.children.push(child)},classList:{add(){},toggle(){}},setAttribute(){},style:{setProperty(){}}}}
const mark=name=>[{id:'point',name,section:'answer',ranges:[{start:0,end:2}]}];
const point=(id,name,start=0)=>({id,name,ranges:[{start,end:start+2}]});
async function fixture(t){
  const {handlers,exchange}=await api;
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'point-save-'));
  const db=(await openLibraryV48(path.join(root,'db'),path.join(root,'bak'),Date.now())).repository;
  t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true,maxRetries:3})});
  const study=await StudyService.create(db);
  const parentId=db.create({kind:'folder',title:'root'}).node.id;
  const id=db.create({kind:'cloze',title:'test',parentId,content:'front',answer:'answer'}).node.id;
  study.register(id);
  const ctx={repository:db,study,ops:{scheduleFtsFlush(){}},directory:{invalidate(){}}};
  const key='cardReadingPoints:'+id;
  const act=(name,payload)=>handlers[name](ctx,payload,payload);
  const proof=()=>({before:db.getSetting(key),revision:db.getNode(id).revision});
  return {act,db,id,key,proof,sync:()=>exchange(db,id),write:value=>act('settingSet',{key,...proof(),value})};
}
test('实际 settingSet 首次兼容、改名、删除墓碑、撤销重建及过期写保护',async t=>{
  const {act,db,id,key,proof,sync,write}=await fixture(t);
  act('settingSet',{key,value:mark('initial')});
  const stale=proof();
  write(mark('renamed'));
  assert.throws(()=>act('settingSet',{key,...stale,value:[]}));
  assert.throws(()=>act('settingSet',{key,value:[]}));
  assert.throws(()=>act('settingSet',{key:'syncPointHistoryV1:'+id,value:null}));
  assert.deepEqual(db.getSetting(key),mark('renamed'));
  write([]);
  write(mark('renamed'));
  const {events}=sync();
  assert.deepEqual(events.map(e=>e.value?.name??null),['initial','renamed',null,'renamed']);
  for(let i=1;i<4;i++)assert.equal(events[i].parent,events[i-1].event);
  act('settingSet',{key:'cardViewState:'+id,value:{position:5}});
  assert.deepEqual(db.getSetting('cardViewState:'+id),{position:5});
});
test('原有未建档列表首次删除也保留墓碑，改型与撤销写出连续坐标',async t=>{
  const {act,db,id,key,sync,write}=await fixture(t);
  db.setSetting(key,{points:mark('old'),version:1});
  write([]);
  assert.deepEqual(db.getSetting(key),{points:[],version:1});
  write(mark('old'));
  const result=act('changeKind',{id,kind:'topic'});
  const moved=db.getSetting(key).points[0];
  assert.equal(moved.section,'question');
  assert.equal(moved.ranges[0].start,12);
  act('undoChangeKind',result.kindChangeUndo);
  assert.deepEqual(db.getSetting(key),{points:mark('old'),version:1});
  const {events}=sync();
  assert.deepEqual(events.map(e=>e.value?.section??null),['answer',null,'answer','question','answer']);
});
test('实际 save 按旧修订和点快照一起保存，越界、先到的改名必须回滚',async t=>{
  const {act,db,id,key,proof,sync,write}=await fixture(t);
  write(mark('old'));
  const save=(answer,change)=>act('save',{id,content:'front',answer,revision:change.revision,readingPointChange:change});
  const old=proof();
  assert.throws(()=>save('x',{...old,value:mark('outside')}));
  assert.deepEqual(proof(),old);
  assert.equal(db.getNode(id).answer,'answer');
  write(mark('new'));
  assert.throws(()=>save('',{...old,value:[]}));
  assert.deepEqual(db.getSetting(key),mark('new'));
  save('',{...proof(),value:[]});
  assert.equal(db.getNode(id).answer,'');
  assert.deepEqual(db.getSetting(key),[]);
  assert.deepEqual(sync().events.map(e=>e.value?.name??null),['old','new',null]);
});

test('WorkspaceEditor 写入中再次改名逐次核对前态，删除正文和阅读点同次提交',async t=>{
  const {act,db,id,key,sync}=await fixture(t);
  const {WorkspaceEditor}=await api;
  const calls=[];
  let release;
  const waiting=new Promise(done=>{release=done});
  const host=element(),splits=[];
  let refreshes=0;
  const ui=new WorkspaceEditor(host,{
    drafts:{
      onSaved(){},onAutosave(){},onChange(){},
      request:async(name,input)=>{
        calls.push(name);
        if(calls.length===1)await waiting;
        return act(name,input);
      },
    },
    view:{writeSplit:input=>splits.push(input)},
    outline:{refresh:()=>refreshes++},
    navigation:{},selection:{},attachments:{},
  });
  ui.mount({note:db.getNode(id),readingPoints:null},{presentation:()=>({})});
  const rule=host.children[0].children[0].children.find(el=>el.className==='card-rule');
  rule.onkeydown({key:'ArrowDown',preventDefault(){}});
  assert.deepEqual(splits,[{key:'cardSplit:'+id,value:55}]);
  assert.deepEqual(calls,[]);
  const back=ui.editors.answer;
  back.options.onStructureChange();
  assert.equal(refreshes,1);
  back.points=mark('first');
  back.options.onReadingPointsChanged();
  assert.equal(refreshes,2);
  const saving=ui.save();
  back.points=mark('second');
  back.options.onReadingPointsChanged();
  release();
  await saving;
  assert.deepEqual(db.getSetting(key),mark('second'));
  back.points=[];
  back.options.onReadingPointsChanged();
  back.options.onChange('',true,{text:'',objects:[]});
  await ui.save();
  assert.deepEqual(calls,['settingSet','settingSet','save']);
  assert.deepEqual(sync().events.map(e=>e.value?.name??null),['first','second',null]);
  assert.equal(db.getNode(id).answer,'');
  assert.equal(ui.hasPendingEdits,false);
});

for (const action of ['settingSet', 'save']) {
  test(`WorkspaceEditor ${action} 同名顺延后以落盘值继续保存，写入期间的新编辑不丢失`, async t => {
    const {act,db,id,key}=await fixture(t);
    const {WorkspaceEditor}=await api;
    const writes=[];
    const gate=Promise.withResolvers(), started=Promise.withResolvers();
    const ui=new WorkspaceEditor(element(),{
      drafts:{
        onSaved(){},onAutosave(){},onChange(){},
        request:async(name,input)=>{
          assert.equal(name,action);
          if (!writes.length) { started.resolve(); await gate.promise; }
          else assert.deepEqual((input.readingPointChange ?? input).before,writes.at(-1));
          const result=act(name,input);
          writes.push(db.getSetting(key));
          return result;
        },
      },
      view:{writeSplit(){}},outline:{refresh(){}},navigation:{},selection:{},attachments:{},
    });
    ui.mount({note:db.getNode(id),readingPoints:null},{presentation:()=>({})});
    const front=ui.editors.question,back=ui.editors.answer;
    const point=(id,name)=>({id,name,ranges:[{start:0,end:2}]});
    const edit=(n,name)=>{
      front.points=[point('q1','重点')];
      back.points=[point('a1',name)];
      back.options.onReadingPointsChanged();
      if (action==='save') front.options.onChange('front'+n,true,{text:'front'+n,objects:[]});
    };
    edit(1,'重点');
    const saving=ui.save();
    await started.promise;
    edit(2,'后续');
    gate.resolve();
    await saving;
    edit(3,'最终');
    await ui.save();
    assert.deepEqual(writes.map(row=>row.map(p=>p.name)),[['重点','重点(2)'],['重点','后续'],['重点','最终']]);
    assert.equal(db.getNode(id).content,action==='save'?'front3':'front');
    assert.equal(ui.hasPendingEdits,false);
  });
}
