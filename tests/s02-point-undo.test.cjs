const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const local=require('node:module').createRequire(path.resolve('package.json'));
const {Repository,StudyService,openLibraryV48}=local('./dist/storage-test.cjs');
const api=local('esbuild').build({
  stdin:{contents:`
    export {WORKER_ACTION_HANDLERS as handlers} from './src/worker/handlers';
    export {createUndoBridge} from './src/ui/workspace/app-undo';
    export {createUndoStack} from './src/ui/primitives/undo-stack';
    export {attachmentField} from './src/ui/editor/attachments';
    export {handleViewUpdate, ChangeDelivery} from './src/ui/editor/change-emitter';
    export {readingPointExtension,listReadingPoints} from './src/ui/editor/reading-points';
    export {restoreDocument} from './src/ui/editor/restore-document';
    export {EditorState} from '@codemirror/state';
    export {history,undo,redo} from '@codemirror/commands';
  `,resolveDir:process.cwd()},
  bundle:true,platform:'node',format:'cjs',write:false,external:['electron','sharp'],loader:{'.md':'text'},
  plugins:[{name:'no-dom',setup(b){
    b.onResolve({filter:/^\.\.\/editor$/},a=>a.importer.endsWith('app-undo.ts')?{path:path.resolve('src/ui/editor/reading-point-store.ts')}:undefined);
    b.onResolve({filter:/^\.\.\/primitives$/},a=>a.importer.endsWith('change-emitter.ts')?{path:path.resolve('src/ui/primitives/undo-stack.ts')}:undefined);
    b.onResolve({filter:/^\.\/widgets$/},a=>a.importer.endsWith('change-emitter.ts')?{path:'widgets',namespace:'fake'}:undefined);
    b.onLoad({filter:/.*/,namespace:'fake'},()=>({contents:'export function paintMathSelection(){}'}));
  }}]
}).then(({outputFiles})=>{
  const mod={exports:{}};
  new Function('require','module','exports','__dirname','__filename',outputFiles[0].text)(local,mod,mod.exports,process.cwd(),__filename);
  return mod.exports;
});
const mark={id:'p',name:'initial',ranges:[{start:0,end:2}]};
const point={...mark,section:'question'},answer={...mark,id:'a',section:'answer'};
async function fixture(t){
  const lib=await api;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v48-point-undo-')),folder=path.join(dir,'base');
  let db=(await openLibraryV48(folder,path.join(dir,'bak'),Date.now())).repository;
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})});
  let study=await StudyService.create(db);
  const parentId=db.create({kind:'folder',title:'folder'}).node.id;
  const id=db.create({kind:'cloze',title:'card',parentId,content:'ABCD',answer:'back'}).node.id;
  study.register(id);
  const key='cardReadingPoints:'+id;
  const act=(action,body)=>lib.handlers[action]({repository:db,study,ops:{scheduleFtsFlush(){}}},body,body);
  act('settingSet',{key,value:[point,answer]});
  const points=()=>db.getSetting(key),note=()=>db.getNode(id);
  const proof=()=>({revision:note().revision,before:points()});
  const reopen=async()=>{db.close();db=new Repository(folder);study=await StudyService.create(db)};
  const stack=lib.createUndoStack(),editor={current:null,forgetDraft(){}};
  const bridge=lib.createUndoBridge({
    services:{save:async()=>{},request:act},
    undoStack:stack,
    editor:{workspaceEditor:editor},
    views:{browser:()=>({hasUnsavedEdit:()=>false,reloadEdit:async()=>{}}),session:{applyPresentation(){}}},
    refresh:{counts:async()=>{},anchors:async()=>{}}
  });
  const view={contentDOM:{querySelectorAll:()=>[]},composing:false,
    state:lib.EditorState.create({doc:'ABCD',extensions:[lib.attachmentField,lib.readingPointExtension({points:[mark]}),lib.history()]}),
    dispatch:tr=>{view.state=tr.state},scrollSnapshot:()=>({value:{range:{to:0}},map:()=>undefined}),
    setState:state=>{view.state=state}};
  const marks=()=>lib.listReadingPoints(view.state);
  function edit(changes,typing=false){
    const current=note(),tr=view.state.update({changes,userEvent:typing?'input.type':'delete'});
    view.dispatch(tr);
    lib.handleViewUpdate({startState:tr.startState,state:tr.state,docChanged:true,transactions:[tr],view},{
      currentSyntaxMode:()=>'full',anchorEditsFor:()=>[],
      onChange:(value,typing,document,composition,anchors,points)=>
        bridge.recordTextChange({note:current,content:current.content,documents:current.documents},'question',value,typing,composition,anchors,points)
    },new lib.ChangeDelivery());
    act('save',{id,content:tr.state.doc.toString(),answer:'back',revision:current.revision,
      readingPointChange:{...proof(),value:[...marks().map(m=>({...m,section:'question'})),answer]}});
  }
  const undo=()=>{const entry=stack.latest();return entry.run(()=>stack.remove(entry))};
  const mount=()=>{
    editor.current={note:note()};
    editor.editors={question:{restoreDocument:(...args)=>lib.restoreDocument(view,...args)}};
    editor.acceptUndoPoints=(draft,raw)=>assert.deepEqual(raw,points());
  };
  return {db,key,note,points,reopen,edit,undo,stack,marks,mount,view,
    rename:()=>act('settingSet',{key,...proof(),value:[{...point,name:'remote'},answer]})};
}
test('跨卡撤销含点区段删除后重开，继续编辑和再次撤销，保留另一面阅读点',async t=>{
  const a=await fixture(t);
  a.edit({from:0,to:2});
  assert.deepEqual(a.points(),[answer]);
  await a.undo();await a.reopen();
  assert.equal(a.note().content,'ABCD');
  assert.deepEqual(a.points().find(m=>m.id==='p'),point);
  assert.deepEqual(a.points().find(m=>m.id==='a'),answer);
  const lib=await api;
  assert.equal(lib.undo(a.view),true);
  assert.deepEqual(a.marks(),[mark]);
  assert.equal(lib.redo(a.view),true);
  assert.deepEqual(a.marks(),[]);
  assert.equal(lib.undo(a.view),true);
  a.edit({from:0,to:2});
  await a.undo();await a.reopen();
  assert.equal(a.note().content,'ABCD');
  assert.equal(a.points().length,2);
});
test('同卡连续输入撤销恢复起始点位，随后不改变点位的编辑也可撤销并继续保存',async t=>{
  const a=await fixture(t);
  a.edit({from:0,insert:'x'},true);a.edit({from:0,insert:'y'},true);
  assert.equal(a.stack.size(),1);
  a.mount();await a.undo();
  assert.deepEqual(a.marks(),[mark]);
  a.edit({from:4,insert:'!'});await a.undo();await a.reopen();
  a.edit({from:4,insert:'?'});
  assert.equal(a.note().content,'ABCD?');
  assert.deepEqual(a.points(),[point,answer]);
});
test('撤销不得覆盖迟到改名，点位落盘失败时正文与点位一起回滚',async t=>{
  const a=await fixture(t);
  a.edit({from:4,insert:'!'});a.rename();
  await assert.rejects(a.undo(),/正文已变化/);
  assert.equal(a.note().content,'ABCD!');
  assert.equal(a.points()[0].name,'remote');
  const b=await fixture(t);
  b.edit({from:0,to:2});
  const write=b.db.setSetting.bind(b.db);
  b.db.setSetting=(key,value)=>{if(key===b.key)throw Error('write failed');return write(key,value)};
  await assert.rejects(b.undo(),/write failed/);
  await b.reopen();
  assert.equal(b.note().content,'CD');
  assert.deepEqual(b.points(),[answer]);
});

test('正文连续撤销与重做恢复阅读点，新编辑截断重做分支',async t=>{
  const a=await fixture(t);
  const replay=redo=>{
    const entry=redo?a.stack.nextRedo():a.stack.latest();
    return entry.run(inverse=>a.stack.transfer(entry,redo,inverse));
  };
  a.mount();a.edit({from:0,to:2});a.edit({from:0,insert:'新'});
  await replay(false);await replay(false);
  assert.equal(a.note().content,'ABCD');assert.deepEqual(a.marks(),[mark]);
  await replay(true);assert.equal(a.note().content,'CD');assert.deepEqual(a.marks(),[]);
  await replay(true);assert.equal(a.note().content,'新CD');
  await replay(false);a.edit({from:0,insert:'另'},true);
  assert.equal(a.stack.nextRedo(),undefined);
  assert.equal(a.note().content,'另CD');
});

test('正文撤销已提交后刷新失败，重做仍可用；未提交的失效项照常退出栈', async () => {
  const { createUndoBridge, createUndoStack } = await api;
  const stack = createUndoStack();
  const problem = new Error('refresh failed');
  const workspace = { inert: false };
  let pending;
  const bridge = createUndoBridge({
    services: { enqueue: run => (pending = run()) },
    undoStack: stack,
    editor: {
      workspaceEditor: { flushEditorChanges() {}, current: { note: { id: 'card' } }, beginTextUndo() {} },
      editorStack: () => workspace,
      focusedEditor: () => null,
    },
    views: { session: { renderControls() {} } },
    refresh: {},
  });
  const text = { id: 'card' };
  const inverse = { text, async run(applied) { applied(entry); } };
  const entry = { text, async run(applied) { applied(inverse); throw problem; } };
  stack.push(entry);
  bridge.undoLatest();
  await assert.rejects(pending, error => error === problem);
  assert.equal(workspace.inert, false);
  assert.equal(stack.size(), 0);
  assert.equal(stack.nextRedo(), inverse);
  bridge.redoLatest();
  await pending;
  assert.equal(stack.latest(), entry);
  stack.push({ text, async run() { throw problem; } });
  bridge.undoLatest();
  await assert.rejects(pending, error => error === problem);
  assert.equal(stack.latest(), entry);
  assert.equal(stack.nextRedo(), undefined);
});
