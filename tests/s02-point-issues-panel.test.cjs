// 真实 IPC 注册、Worker 动作和面板源码。模拟 Electron 发送方、预加载调用与 DOM。
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const {openLibraryV48,exchangeReadingPoints}=require('../dist/storage-test.cjs');
const document={createElement(tag){
  return {tag,children:[],style:{},classList:{add(){},remove(){}},setAttribute(){},
    append(...nodes){this.children.push(...nodes)},replaceChildren(...nodes){this.children=nodes},
    get all(){return [this,...this.children.flatMap(c=>c.all)]},
    get text(){return this.all.map(c=>c.textContent).filter(Boolean).join(' ')},
  };
}};
const window={reading:{}};
const wait=()=>new Promise(r=>setImmediate(r));
const api=require('esbuild').build({
  stdin:{resolveDir:root,contents:[
    "export {readingPointIssues} from './src/features/sync/point-issues';",
    "export {createConflictManager} from './src/features/sync/conflict-manager';",
    "export {bindPointIssueEntry} from './src/ui/preferences/sync-overview';",
    "export {registerSyncIpc} from './src/sync/runtime/ipc-bridge';",
    "export {READING_POINT_HANDLERS} from './src/worker/handlers/reading-points';",
    "export {setLocale} from './src/core/i18n';",
  ].join('\n')},
  bundle:true,format:'cjs',platform:'node',write:false,external:['sharp','electron'],loader:{'.md':'text'},
}).then(({outputFiles})=>{
  const mod={exports:{}};
  new Function('module','exports','require','document','window',outputFiles[0].text)(mod,mod.exports,require,document,window);
  return mod.exports;
});
test('只读 IPC 验证来源与游标，实际 Worker 不写库，双语展示不出现裁决按钮',async t=>{
  const {registerSyncIpc,READING_POINT_HANDLERS,readingPointIssues,setLocale}=await api;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'point-panel-'));
  const db=(await openLibraryV48(path.join(dir,'db'),path.join(dir,'bak'),Date.now())).repository;
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})});
  const id=db.create({kind:'topic',title:'Title',content:'Test',parentId:db.create({kind:'folder',title:'Folder'}).node.id}).node.id;
  const key='cardReadingPoints:'+id,h='syncPointHistoryV1:'+id;
  const mark=name=>[{id:'p',name,section:'question',ranges:[{start:0,end:2}]}];
  db.setSetting(key,mark('old'));
  exchangeReadingPoints(db,id);
  const initial=db.getSetting(h);
  db.setSetting(key,[]);
  const right=exchangeReadingPoints(db,id).events;
  db.setSetting(h,initial);
  db.setSetting(key,mark('<b>left</b>'));
  assert.equal(exchangeReadingPoints(db,id,right).conflicts.length,1);
  const actions=[],map=new Map();
  registerSyncIpc({handle:(k,v)=>map.set(k,v)},{
    windows:{canHandleConflicts:sender=>sender==='trusted'},
    database:{call:(action,body)=>{
      actions.push(action);assert.equal(action,'syncPointIssues');
      return READING_POINT_HANDLERS[action]({repository:db},body,body);
    }}
  });
  const handle=map.get('sync:point-issues');
  await assert.rejects(handle({sender:'other'},null));
  await assert.rejects(handle({sender:'trusted'},{choice:'discard'}));
  await assert.rejects(handle({sender:'trusted'},[]));
  assert.equal(actions.length,0);
  window.reading.syncPointIssues=cursor=>handle({sender:'trusted'},cursor);
  await assert.rejects(window.reading.syncPointIssues({cardId:'*',pointId:'foo'}));
  await assert.rejects(window.reading.syncPointIssues({cardId:id,pointId:'x'.repeat(129)}));
  const changes=()=>db.query('SELECT total_changes() AS n').get().n;
  const before=changes();
  db.query('PRAGMA query_only=ON').run();
  for(const locale of ['zh-CN','en']){
    setLocale(locale);
    const n=actions.length;
    const panel=readingPointIssues();
    assert.equal(actions.length,n);
    panel.open=true;panel.ontoggle();await wait();
    assert.equal(actions.length,n+1);
    assert.ok(panel.text.includes('Title')&&panel.text.includes(id)&&panel.text.includes('<b>left</b>'));
    assert.ok(panel.text.includes(locale==='en'?'Name before deletion · old':'删除前名称 · old'));
    assert.ok(panel.text.includes(locale==='en'?'Currently shown':'当前显示'));
    assert.deepEqual(panel.all.filter(c=>c.tag==='button').map(c=>c.textContent),
      locale==='en'?['Refresh','Check more cards']:['刷新','继续检查']);
    assert.equal(panel.all.some(c=>c.tag==='b'),false);
    if(locale==='en')assert.doesNotMatch(panel.text,/[\u3400-\u9fff]/u);
  }
  assert.equal(changes(),before);
});
test('关闭后的迟到结果不串页，空页仍可继续，刷新异常不影响其他区域',async()=>{
  const {readingPointIssues,setLocale}=await api;
  setLocale('zh-CN');
  let done;
  window.reading.syncPointIssues=()=>new Promise(r=>{done=r});
  const panel=readingPointIssues();
  panel.open=true;panel.ontoggle();
  panel.open=false;panel.ontoggle();
  const cursor={cardId:'a',pointId:null};
  const calls=[];
  window.reading.syncPointIssues=async after=>{calls.push(after);return after?{items:[],next:null}:{items:[],next:cursor}};
  panel.open=true;panel.ontoggle();await wait();
  const [reload,more]=panel.all.filter(c=>c.tag==='button');
  assert.equal(more.hidden,false);
  done({items:[],next:null});await wait();
  assert.equal(more.hidden,false);
  await more.onclick();
  assert.equal(more.hidden,true);
  assert.deepEqual(calls,[null,cursor]);
  assert.match(panel.text,/未找到阅读点/);
  window.reading.syncPointIssues=async()=>{throw Error('test error')};
  await reload.onclick();
  assert.match(panel.text,/test error/);
  assert.equal(reload.disabled,false);
});

test('普通冲突为零时独立窗口仍有双语阅读点入口，原查看冲突不变',async()=>{
  const {bindPointIssueEntry,createConflictManager,setLocale}=await api;
  const html=fs.readFileSync(path.join(root,'src/ui/sync.html'),'utf8');
  assert.match(html,/<button type="button" role="tab" id="pointIssues"[^>]*aria-describedby="pointIssuesHint">/);
  assert.match(html,/<small id="pointIssuesHint"/);
  for(const language of ['zh-CN','en']){
    setLocale(language);
    const nodes=Object.fromEntries(['pointIssues','pointIssuesHint','error','conflicts'].map(k=>[k,document.createElement('button')]));
    document.getElementById=id=>nodes[id];
    const calls=[];
    const original=()=>calls.push('ordinary');
    nodes.conflicts.onclick=original;
    window.syncOverview={settings:async()=>calls.push('settings')};
    bindPointIssueEntry(window.syncOverview.settings);
    assert.equal(nodes.conflicts.onclick,original);
    assert.ok(!nodes.pointIssues.disabled&&!nodes.pointIssues.hidden);
    assert.equal(nodes.pointIssues.text,language==='en'?'Reading point conflicts':'阅读点冲突');
    assert.match(nodes.pointIssuesHint.text,language==='en'?/excluded from the conflict total/:/不计入同步冲突总数/);
    nodes.pointIssues.onclick();
    nodes.conflicts.onclick();
    assert.deepEqual(calls,['settings','ordinary']);
    window.reading={
      syncClearRatings:async()=>[],
      syncConflicts:async()=>({count:0,items:[]}),
      syncConflictHistory:async()=>({schedule:[],content:[]}),
      syncPointIssues:async()=>{
        calls.push('points');
        return {items:[{cardId:'card-1',pointId:'point-1',cardState:'active',title:'Card',status:'conflict',branches:[],missing:[],local:'unseen'}],next:null};
      },
    };
    const manager=createConflictManager({section:()=>document.createElement('section'),openConflicts:()=>assert.fail()});
    await wait();
    assert.ok(!manager.section.hidden);
    const first=manager.section.children[0].children[0];
    assert.equal(first.tag,'details');
    assert.ok(!first.hidden);
    first.open=true;first.ontoggle();await wait();
    assert.deepEqual(calls,['settings','ordinary','points']);
    assert.match(first.text,/card-1/);
    assert.match(first.text,/point-1/);
  }
});
