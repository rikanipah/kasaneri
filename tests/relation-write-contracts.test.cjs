const assert=require('node:assert/strict');
const {test}=require('node:test');
const {Worker}=require('node:worker_threads');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {DatabaseClient,Repository}=require('../dist/storage-test.cjs');

async function open(name,run){
  const root=mkdtempSync(join(tmpdir(),'worker-'+name+'-')),libraryDir=join(root,'library');
  const client=new DatabaseClient(new Worker(resolve('dist/worker.cjs'),{
    workerData:{libraryDir,trashDir:join(root,'trash'),locale:'en'},
  }),()=>{});
  let db;
  try{
    await client.ready;
    db=new Repository(libraryDir);
    await run(client.request.bind(client),db);
  }finally{db?.close();await client.close();rmSync(root,{recursive:true,force:true});}
}
const key=edge=>[edge.parentId,edge.childId].sort().join('|');
const sorted=edges=>edges.map(key).sort();

test('worker adds memory drop relations without replacing existing parents and can undo the additions', {timeout:15000}, async()=>await open('add-memory-drop',async(req)=>{
  const create=async data=>(await req('create',data)).node.id;
  const folder=await create({kind:'folder',title:'Fixture'});
  const [focus,existing,first,second,peer]=await Promise.all(['Focus','Existing','First','Second','Peer'].map(title=>
    create({kind:'topic',parentId:folder,title,content:'Body'})));
  await req('addMemoryChild',{id:existing,targetId:focus});
  const parents={ids:[first,second],targetId:focus,zone:'parent',add:true};
  const changes=await req('relateMemoryCards',parents);
  assert.equal(changes.length,2);
  assert.deepEqual(await req('relateMemoryCards',parents),[]);
  const related=async(from,to,role)=>(await req('memoryTree',{id:from})).rows
    .some(row=>row.id===to&&row.role===role);
  for(const id of [existing,first,second])assert.ok(await related(focus,id,'parent'));
  assert.ok(await related(first,focus,'child'));
  const peers=await req('relateMemoryCards',{ids:[peer],targetId:focus,zone:'sibling',add:true});
  assert.ok(await related(focus,peer,'sibling'));
  assert.ok(await related(peer,focus,'sibling'));
  await assert.rejects(req('relateMemoryCards',{ids:[existing],targetId:focus,zone:'child',add:true}),/cycle|loop/i);
  assert.equal((await req('get',{id:focus})).parentId,folder);
  await req('restoreMemoryEdges',{changes:[...changes,...peers]});
  assert.ok(await related(focus,existing,'parent'));
  assert.equal(await related(focus,first,'parent'),false);
  assert.equal(await related(focus,second,'parent'),false);
  assert.equal(await related(focus,peer,'sibling'),false);
}));

test('直属档由待办树映射，定向移动保留子树并可撤销选区高亮',{timeout:15000},async()=>await open('direct-directory',async(req)=>{
  const create=async(parentId,title,kind='topic')=>(await req('create',{parentId,title,kind,content:'Selected text',answer:'Answer'})).node;
  const folder=await create(null,'Folder','folder');
  const other=await create(null,'Other','folder');
  const grandparent=await create(folder.id,'Grandparent');
  const parent=await create(grandparent.id,'Parent');
  const uncle=await create(grandparent.id,'Uncle');
  const focus=await create(parent.id,'Focus');
  const sibling=await create(parent.id,'Sibling');
  const cousin=await create(sibling.id,'Cousin');
  const child=await create(focus.id,'Child');
  const grandchild=await create(child.id,'Grandchild');
  const target=await create(other.id,'Target','cloze');
  const descendant=await create(target.id,'Descendant');
  const snapshot=async()=>(await req('memoryTree',{id:focus.id,branch:'memory'})).rows;
  const row=(rows,card)=>rows.find(item=>item.id===card.id);
  const original=await snapshot();
  const topLevel=await create(folder.id,'Parallel');
  const topRows=(await req('memoryTree',{id:grandparent.id,branch:'memory'})).rows;
  assert.equal(row(topRows,topLevel),undefined);
  const noMove=await req('placeDirectCards',{ids:[topLevel.id],targetId:grandparent.id,zone:'sibling',
    anchor:{section:'question',from:0,to:8,sourceRevision:grandparent.revision}});
  assert.equal(noMove.undo.move,undefined);
  assert.equal((await req('get',{id:topLevel.id})).position,topLevel.position);
  assert.ok((await req('anchors',{id:grandparent.id})).some(anchor=>anchor.id===topLevel.id));
  await req('undoDirectCards',noMove.undo);
  assert.deepEqual(original.filter(item=>item.role==='parent').map(item=>item.id),[grandparent.id,parent.id]);
  assert.equal(row(original,parent).parentId,grandparent.id);
  assert.equal(row(original,sibling).role,'sibling');
  assert.equal(row(original,child).role,'child');
  assert.equal(row(original,grandchild).parentId,child.id);
  for(const excluded of [folder,uncle,cousin,target])assert.equal(row(original,excluded),undefined);
  const place=(zone,anchor)=>req('placeDirectCards',{ids:[target.id],targetId:focus.id,zone,anchor});
  const anchor={section:'question',from:0,to:8,sourceRevision:focus.revision};
  await assert.rejects(place('child',{...anchor,sourceRevision:focus.revision+1}),/source|changed/i);
  assert.equal((await req('get',{id:target.id})).parentId,other.id);
  for(const zone of ['parent','sibling','child']){
    const {undo}=await place(zone,anchor);
    const rows=await snapshot();
    assert.equal(row(rows,target).role,zone);
    assert.equal((await req('get',{id:descendant.id})).parentId,target.id);
    assert.equal((await req('get',{id:descendant.id})).folderId,folder.id);
    const highlight=(await req('anchors',{id:focus.id})).find(item=>item.id===target.id);
    assert.equal(highlight.anchor.quote,'Selected');
    assert.equal(highlight.anchor.highlight,'cloze');
    await req('undoDirectCards',undo);
    assert.deepEqual(await snapshot(),original);
    assert.equal((await req('get',{id:descendant.id})).folderId,other.id);
    assert.equal((await req('anchors',{id:focus.id})).some(item=>item.id===target.id),false);
  }
}));

test('worker validates related cards and presents reciprocal roles without changing direct edges', {timeout:15000}, async()=>await open('related-contract',async(req,db)=>{
  const create=async data=>(await req('create',data)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const [a,b,c,d]=await Promise.all(['A','B','C','D'].map(title=>create({kind:'cloze',parentId:folder.id,title,content:'Q',answer:'A'})));
  const relations=id=>req('cardRelations',{id});
  const edges=()=>req('memoryEdges',{ids:[a.id,b.id,c.id,d.id]});
  const events=()=>db.query("SELECT scope,state,json_extract(payload,'$.kind') kind FROM memory_events ORDER BY rowid").all().map(row=>({...row}));
  const snapshot=async()=>JSON.stringify([await relations(a.id),await relations(b.id),await relations(c.id),await edges(),events()]);
  const initial=await snapshot();
  for(const invalid of [
    null,undefined,{id:a.id},{targetId:b.id},
    {id:1,targetId:b.id},{id:a.id,targetId:''},{id:'',targetId:b.id},{id:a.id,targetId:null},
    {id:a.id,targetId:b.id,relation:'typo'},{id:a.id,targetId:b.id,relation:'Parent'},
    {id:a.id,targetId:b.id,relation:1},{id:a.id,targetId:b.id,relation:true},{id:a.id,targetId:b.id,relation:null},
  ])await assert.rejects(req('addRelatedCard',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.equal(await snapshot(),initial);

  const row=async(id,targetId,branch='related')=>(await req('memoryTree',{id,branch})).rows.find(item=>item.id===targetId);
  assert.equal(await req('addRelatedCard',{id:a.id,targetId:b.id,relation:'parent'}),true);
  assert.equal((await row(a.id,b.id)).relatedRole,'parent');
  assert.equal((await row(b.id,a.id)).relatedRole,'child');
  assert.equal(await req('addRelatedCard',{id:b.id,targetId:a.id,relation:'child'}),false);
  assert.equal(await req('addRelatedCard',{id:a.id,targetId:c.id,relation:'child'}),true);
  assert.equal((await row(a.id,c.id)).role,'child');
  assert.equal((await row(c.id,a.id)).role,'parent');
  assert.equal(await req('addRelatedCard',{id:b.id,targetId:c.id,relation:'sibling'}),true);
  assert.equal((await row(b.id,c.id)).role,'sibling');
  assert.equal((await row(c.id,b.id)).role,'sibling');
  assert.equal(await req('addRelatedCard',{id:b.id,targetId:c.id}),false);
  assert.deepEqual(await edges(),[]);
  assert.equal(await row(a.id,b.id,'memory'),undefined);
  assert.equal(await row(a.id,b.id,'prerequisite'),undefined);

  await req('addMemoryChild',{id:a.id,targetId:b.id});
  assert.equal(await row(a.id,b.id,'memory'),undefined);
  assert.equal((await row(a.id,b.id)).role,'parent');
  assert.equal(await req('addRelatedCard',{id:a.id,targetId:d.id}),true);
  assert.equal((await row(a.id,d.id)).role,'related');
  assert.equal((await row(d.id,a.id)).relatedRole,undefined);
  const removed=await req('removeCurrentCardRelations',{id:a.id});
  assert.equal(await row(a.id,b.id),undefined);
  await req('restoreCardRelations',removed);
  assert.equal((await row(b.id,a.id)).relatedRole,'child');
  assert.equal((await row(d.id,a.id)).role,'related');
}));

test('worker supports root siblings, reversible promotion and relabeling from either card', {timeout:15000}, async()=>await open('root-siblings',async(req)=>{
  const create=async data=>(await req('create',data)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const [parent,child,other]=await Promise.all(['三相图的定义','三相图怎么看','其他卡片'].map(title=>
    create({kind:'cloze',parentId:folder.id,title,content:'Q',answer:'A'})));
  const row=async(id,targetId)=>(await req('memoryTree',{id})).rows.find(item=>item.id===targetId);

  await req('addMemoryChild',{id:parent.id,targetId:child.id,requirePrerequisite:true});
  // 子卡先学；父卡待解锁。
  assert.equal((await row(parent.id,child.id)).role,'child');
  assert.equal((await row(parent.id,child.id)).prerequisiteRole,'child');
  assert.equal((await row(parent.id,child.id)).prerequisiteDirection,'requires');
  assert.equal((await row(child.id,parent.id)).role,'parent');
  assert.equal((await row(child.id,parent.id)).prerequisiteRole,'parent');
  assert.equal((await row(child.id,parent.id)).prerequisiteDirection,'requiredBy');
  await req('setPrerequisite',{id:parent.id,prerequisiteId:child.id,mode:'ignore',expected:'require'});
  await req('addRelatedCard',{id:parent.id,targetId:child.id});

  const changes=await req('relateMemoryCards',{ids:[parent.id],targetId:child.id,zone:'sibling',parentId:parent.id});
  assert.equal(changes.length,1);
  for(const [from,to] of [[parent,child],[child,parent]]){
    const sibling=await row(from.id,to.id);
    assert.equal(sibling.role,'sibling');
    assert.equal(sibling.depth,0);
    assert.equal(sibling.arrow,true);
    assert.equal((await req('get',{id:to.id})).parentId,folder.id);
  }
  assert.deepEqual(await req('relateMemoryCards',{ids:[child.id],targetId:parent.id,zone:'sibling'}),[]);
  const move=await req('relateMemoryCards',{ids:[child.id],targetId:other.id,zone:'child'});
  assert.equal((await row(parent.id,child.id)).role,'related');
  assert.equal((await row(other.id,child.id)).role,'child');
  await req('restoreMemoryEdges',{changes:move});
  assert.equal((await row(parent.id,child.id)).role,'sibling');
  await req('restoreMemoryEdges',{changes});
  assert.equal((await row(parent.id,child.id)).role,'child');
  assert.equal((await row(child.id,parent.id)).role,'parent');

  await req('setPrerequisite',{id:parent.id,prerequisiteId:other.id,mode:'require',expected:null});
  assert.equal((await row(parent.id,other.id)).prerequisiteRole,'child');
  assert.equal((await row(other.id,parent.id)).prerequisiteRole,'parent');
}));

test('highlight relations use the memory focus and preserve the source highlight', {timeout:15000}, async()=>await open('highlight-memory',async(req,db)=>{
  const create=async input=>(await req('create',input)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const source=await create({kind:'topic',parentId:folder.id,content:'abcdefghijk'});
  const focus=await create({kind:'topic',parentId:folder.id,title:'Focus'});
  const targets=[];
  for(const from of [0,2,4]){
    targets.push(await create({kind:'topic',parentId:folder.id,sourceId:source.id,from,to:from+2,revision:source.revision}));
  }
  const anchors=await req('anchors',{id:source.id});
  const [parent,sibling,child]=targets;
  const add=(target,kind,role,section='question')=>req('addHighlightMemoryRelation',{
    sourceId:source.id,focusId:focus.id,targetId:target.id,kind,role,section,
  });
  await assert.rejects(add(parent,'related','parent','answer'),/highlight has changed/);
  assert.equal(await add(parent,'related','parent'),true);
  await assert.rejects(add(sibling,'prerequisite','sibling'),/Invalid request/);
  assert.equal(await add(sibling,'prerequisite','child'),true);
  assert.equal(await add(child,'memory','child'),true);
  assert.equal(await add(sibling,'prerequisite','child'),false);

  const row=async(target,branch)=>(await req('memoryTree',{id:focus.id,branch})).rows.find(row=>row.id===target.id);
  assert.equal((await row(parent,'related')).relatedRole,'parent');
  assert.equal((await row(sibling,'prerequisite')).prerequisiteRole,'child');
  const legacy=(await req('memoryTree',{id:focus.id})).rows;
  assert.equal(legacy.find(row=>row.id===child.id).role,'child');
  for(const target of targets)assert.equal(await row(target,'memory'),undefined);
  assert.equal(db.query("SELECT mode FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?")
    .get(sibling.id,focus.id)?.mode,'require');
  assert.deepEqual(await req('cardRelations',{id:source.id}),[]);
  assert.deepEqual(await req('anchors',{id:source.id}),anchors);
  for(const target of targets)assert.equal((await req('get',{id:target.id})).parentId,folder.id);
}));

test('prerequisite batches commit both directions once and roll back as a group', {timeout:15000}, async()=>await open('prerequisite-batch',async(req,db)=>{
  const create=async input=>(await req('create',input)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const [focus,a,b,c,d]=await Promise.all(['Focus','A','B','C','D'].map(title=>create({kind:'cloze',parentId:folder.id,title})));
  const rules=()=>db.query("SELECT prerequisite_id AS p,dependent_id AS d FROM card_dependency_overrides WHERE mode='require'")
    .all().map(row=>row.p+'->'+row.d).sort();
  await assert.rejects(req('addMemoryPrerequisites',{id:focus.id,targetIds:[a.id,'missing'],role:'parent'}),/Card not found/);
  assert.deepEqual(await req('cardRelations',{id:focus.id}),[]);
  assert.deepEqual(rules(),[]);
  assert.equal(await req('addMemoryPrerequisites',{id:focus.id,targetIds:[a.id,b.id,a.id],role:'parent'}),true);
  assert.equal(await req('addMemoryPrerequisites',{id:focus.id,targetIds:[a.id,b.id],role:'parent'}),false);
  assert.equal(await req('addMemoryPrerequisites',{id:focus.id,targetIds:[c.id,d.id],role:'child'}),true);
  assert.deepEqual(rules(),[focus.id+'->'+a.id,focus.id+'->'+b.id,c.id+'->'+focus.id,d.id+'->'+focus.id].sort());
  assert.deepEqual(await req('cardRelations',{id:focus.id}),[]);
  for(const [card,role,inverse] of [[a,'parent','child'],[b,'parent','child'],[c,'child','parent'],[d,'child','parent']]){
    const row=async(from,to)=>(await req('memoryTree',{id:from.id,branch:'prerequisite'})).rows.find(row=>row.id===to.id);
    assert.equal((await row(focus,card)).prerequisiteRole,role);
    assert.equal((await row(card,focus)).prerequisiteRole,inverse);
  }
  await assert.rejects(req('addMemoryPrerequisites',{id:focus.id,targetIds:[c.id],role:'parent'}),/cycle/);
}));

test('worker keeps prerequisite flags explicit on memory-child requests', {timeout:15000}, async()=>await open('memory-child-contract',async(req,db)=>{
  const create=async data=>(await req('create',data)).node;
  const folder=await create({kind:'folder',title:'Fixture'});
  const [a,b,c,d]=await Promise.all(['A','B','C','D'].map(title=>create({kind:'cloze',parentId:folder.id,title,content:'Q',answer:'A'})));
  const edges=()=>req('memoryEdges',{ids:[a.id,b.id,c.id,d.id]});
  const overrides=()=>db.query('SELECT prerequisite_id p,dependent_id d,mode,origin FROM card_dependency_overrides ORDER BY p,d').all().map(row=>({...row}));
  // 先修事件：a_id 是依赖卡，b_id 是先修卡。
  const events=()=>db.query('SELECT scope,state,a_id a,b_id b FROM memory_events ORDER BY rowid').all().map(row=>({...row}));
  const snapshot=async()=>JSON.stringify([await edges(),overrides(),events()]);
  const initial=await snapshot();
  for(const invalid of [
    null,undefined,{id:a.id},{targetId:b.id},
    {id:1,targetId:b.id},{id:a.id,targetId:''},{id:'',targetId:b.id},{id:a.id,targetId:null},
    {id:a.id,targetId:b.id,requirePrerequisite:'true'},{id:a.id,targetId:b.id,requirePrerequisite:1},
    {id:a.id,targetId:b.id,requirePrerequisite:null},
    {id:a.id,targetId:b.id,requireParentPrerequisite:'true'},{id:a.id,targetId:b.id,requireParentPrerequisite:'yes'},
    {id:a.id,targetId:b.id,requireParentPrerequisite:1},{id:a.id,targetId:b.id,requireParentPrerequisite:0},
    {id:a.id,targetId:b.id,requirePrerequisite:true,requireParentPrerequisite:true},
  ])await assert.rejects(req('addMemoryChild',invalid),/Invalid request/,JSON.stringify(invalid));
  assert.equal(await snapshot(),initial);

  assert.equal(await req('addMemoryChild',{id:a.id,targetId:b.id}),true);
  assert.equal(await req('addMemoryChild',{id:a.id,targetId:b.id}),false);
  assert.equal(await req('addMemoryChild',{id:a.id,targetId:b.id,requirePrerequisite:false}),false);
  assert.deepEqual(await overrides(),[]);
  // 先修子卡片：记忆下级是先修。
  assert.equal(await req('addMemoryChild',{id:a.id,targetId:c.id,requirePrerequisite:true}),true);
  assert.deepEqual(overrides(),[{p:c.id,d:a.id,mode:'require',origin:'manual'}]);
  assert.deepEqual((await edges()).filter(e=>e.parentId===a.id).map(e=>e.childId).sort(),[b.id,c.id].sort());
  // 先修父卡片：记忆上级是先修，走 setPrerequisite 的显式路径。
  assert.equal(await req('addMemoryChild',{id:a.id,targetId:d.id,requireParentPrerequisite:true}),true);
  assert.deepEqual(overrides(),[{p:a.id,d:d.id,mode:'require',origin:'manual'},{p:c.id,d:a.id,mode:'require',origin:'manual'}]);
  assert.deepEqual((await edges()).filter(e=>e.parentId===a.id).map(e=>e.childId).sort(),[b.id,c.id,d.id].sort());
  assert.deepEqual(events().filter(row=>row.scope==='prerequisite').map(row=>[row.state,row.a,row.b]),
    [['on',a.id,c.id],['on',d.id,a.id]]);
  assert.equal(events().filter(row=>row.scope==='relation'&&row.state==='on').length,3);

  const before=await snapshot();
  await assert.rejects(req('addMemoryChild',{id:b.id,targetId:a.id,requirePrerequisite:true}),/cycle|循环/);
  assert.equal(await snapshot(),before);
  // 撤回只还记忆边，先修覆盖按设计不动。
  assert.deepEqual(await req('restoreMemoryEdges',{before:[],after:(await edges()).filter(e=>e.parentId===a.id&&e.childId===c.id)}),true);
  assert.ok(!(await edges()).some(e=>e.parentId===a.id&&e.childId===c.id));
  assert.deepEqual(overrides(),[{p:a.id,d:d.id,mode:'require',origin:'manual'},{p:c.id,d:a.id,mode:'require',origin:'manual'}]);
  const latest=events().filter(row=>row.a===a.id&&row.b===c.id).at(-1);
  assert.deepEqual([latest.scope,latest.state],['relation','off']);
}));

test('review queue learns the prerequisite child, then the current card, then its prerequisite parent', {timeout:15000}, async()=>await open('prerequisite-review-order',async(req)=>{
  const cfg=await req('configGet');
  await req('configSave',{settings:{...cfg.settings,buryNew:false,buryReview:false,buryLearning:false},shortcuts:cfg.shortcuts});
  const deck=await req('zoneCreateContainer',{zone:'review',title:'Unlock order',parentId:null});
  const cards=[];
  for(const title of ['A','B','C']){
    const {node}=await req('create',{kind:'cloze',parentId:'folder:unfiled',title,content:'Question',answer:'Answer'});
    await req('zoneMoveCards',{zone:'review',cardIds:[node.id],containerId:deck});
    await req('setStudyEnabled',{id:node.id,enabled:true});
    cards.push(node.id);
  }
  const [a,b,c]=cards;
  await req('addMemoryPrerequisites',{id:a,targetIds:[b],role:'child'});
  await req('addMemoryPrerequisites',{id:a,targetIds:[c],role:'parent'});
  assert.equal((await req('cardInfo',{id:a})).prerequisites.blocked,true);
  assert.equal((await req('cardInfo',{id:c})).prerequisites.blocked,true);
  const row=async id=>(await req('memoryTree',{id:a,branch:'prerequisite'})).rows.find(item=>item.id===id);
  assert.equal((await row(b)).prerequisiteMastered,false);
  assert.equal((await row(c)).prerequisiteMastered,undefined);
  for(const id of [b,a]){
    const active=await req('reviewStart',{folderId:deck,mode:'cards'});
    assert.equal(active.item.id,id);
    const {token,revision}=active.item;
    await req('reviewGrade',{sessionId:active.sessionId,token,revision,rating:4});
  }
  assert.equal((await row(b)).prerequisiteMastered,true);
  const last=await req('reviewStart',{folderId:deck,mode:'cards'});
  assert.equal(last.item.id,c);
}));

test('picking an existing prerequisite saves its highlight and relation atomically', {timeout:15000}, async()=>await open('highlight-prerequisite',async(req,db)=>{
  const create=async(title)=>(await req('create',{kind:'cloze',title,parentId:'folder:unfiled',content:'First second',answer:'Answer'})).node;
  const a=await create('A'),b=await create('B'),c=await create('C');
  const link={sourceId:a.id,targetId:b.id,section:'question',revision:a.revision,from:0,to:5};
  await assert.rejects(req('setDirectedHighlight',{...link,targetId:c.id,to:99,prerequisite:'child'}),/anchor range is empty/);
  assert.equal(db.query('SELECT count(*) AS n FROM card_dependency_overrides').get().n,0);
  const snapshot=id=>req('memoryTree',{id,branch:'prerequisite'});
  const anchors=id=>req('anchors',{id});
  assert.equal((await req('setDirectedHighlight',{...link,prerequisite:'child'})).quote,'First');
  assert.equal((await snapshot(a.id)).rows.find(row=>row.id===b.id).prerequisiteRole,'child');
  assert.equal((await snapshot(b.id)).rows.find(row=>row.id===a.id).prerequisiteRole,'parent');
  await req('setDirectedHighlight',{...link,sourceId:b.id,targetId:a.id,revision:b.revision,from:6,to:12,prerequisite:'parent'});
  assert.equal((await anchors(b.id))[0].anchor.quote,'second');
  await req('setDirectedHighlight',{...link,from:6,to:12,relation:'sibling'});
  assert.deepEqual((await anchors(a.id)).map(row=>row.anchor.highlight).sort(),['prerequisite','related']);
  const next=await req('save',{id:a.id,revision:a.revision,content:'X First second',answer:a.answer});
  assert.equal((await anchors(a.id)).find(row=>row.anchor.highlight==='prerequisite').anchor.start,2);
  await req('setDirectedHighlight',{...link,revision:next.revision,from:8,to:14,prerequisite:true});
  assert.equal((await anchors(a.id)).find(row=>row.anchor.highlight==='prerequisite').anchor.quote,'second');
  await req('removeHighlight',{id:b.id,sourceId:a.id,prerequisite:true});
  assert.deepEqual((await anchors(a.id)).map(row=>row.anchor.highlight),['related']);
  assert.equal((await snapshot(a.id)).rows.find(row=>row.id===b.id).prerequisiteRole,'child');
  assert.equal((await anchors(b.id))[0].anchor.quote,'second');
}));
