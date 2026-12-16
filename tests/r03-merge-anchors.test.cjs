const test=require('node:test'), assert=require('node:assert/strict');
const {mkdtempSync,rmSync,writeFileSync}=require('node:fs');
const {join}=require('node:path'),{tmpdir}=require('node:os');
const {openLibraryV48,StudyService,CardRelations,importAsset}=require(join(__dirname,'../dist/storage-test.cjs'));
const sep='\n\n---\n\n';
const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X2QAAAAASUVORK5CYII=';
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'qa41-merge-'));
 let db,s;
 const open=async()=>{
  db?.close();
  db=(await openLibraryV48(join(dir,'lib'),join(dir,'bak'),Date.now())).repository;
  s=await StudyService.create(db);
 };
 t.after(()=>{db?.close();rmSync(dir,{force:true,recursive:true,maxRetries:3})});
 await open();
 const parentId=db.create({kind:'folder',title:'folder'}).node.id;
 function add(content='',answer=''){
  const id=db.create({kind:'cloze',parentId,content,answer}).node.id;
  s.register(id);
  return id;
 }
 const read=id=>{
  const {content,answer,documents}=db.getNode(id);
  return {content,answer,documents};
 };
 return {dir,open,get db(){return db},get s(){return s},add,read};
}
for(const kind of ['topic','material']){
 for(const mode of ['combine','foreign'])test(kind+' '+mode+' 同向多高亮合并或异源冲突回滚',async t=>{
  const f=await fixture(t);
  const id=f.add('ABCDEF abc','ABCDEF abc'), targetId=f.add('target','ABCDEF abc');
  const edge=()=>new CardRelations(f.db).tree(id,'related').rows.filter(r=>r.id===targetId);
  f.s.setPrerequisite({id,prerequisiteId:targetId,mode:'require'});
  const source=mode==='combine'?id:targetId;
  f.db.setDirectedHighlight({sourceId:source,targetId:source===id?targetId:id,from:7,to:10,
   section:'answer',revision:f.db.getNode(source).revision,relation:source===id?'child':'parent'});
  f.db.setDirectedHighlight({sourceId:id,targetId,from:0,to:6,section:'answer',
   revision:f.db.getNode(id).revision,prerequisite:'child'});
  assert.deepEqual(edge().map(row=>row.role),['child']);
  const snap=()=>({
   node:f.read(id),kind:f.db.getNode(id).kind,
   related:f.db.query('SELECT * FROM card_relations WHERE kind=?').all('related'),
   prereq:f.db.query('SELECT * FROM card_dependency_overrides WHERE dependent_id=?').all(id),
   rows:f.db.anchors(id),opposite:f.db.anchors(targetId),
  });
  const original=snap();
  assert.ok(original.related[0].anchor);
  assert.ok(original.prereq[0].dependent_anchor);
  if(mode==='foreign'){
   assert.throws(()=>f.s.changeKind(id,kind));
   assert.deepEqual(snap(),original);
   await f.open();
   assert.deepEqual(snap(),original);
   return;
  }
  const check=()=>{
   assert.deepEqual(edge().map(row=>row.role),['child']);
   const rows=f.db.anchors(id).filter(row=>row.id===targetId);
   assert.equal(rows.length,1);
   assert.equal(rows[0].anchor.section,'question');
   assert.deepEqual(rows[0].anchor.ranges,[{start:17,end:23},{start:24,end:27}]);
   assert.equal(rows[0].anchor.quote,'ABCDEFabc');
  };
  const change=f.s.changeKind(id,kind);
  check();
  f.s.undoChangeKind(change.kindChangeUndo);
  assert.deepEqual(snap(),original);
  f.s.changeKind(id,kind);
  await f.open();check();
  f.s.changeKind(id,'cloze');check();
 });
 for(const mode of ['direct','related','prerequisite','existing','reverse']) test(kind+' '+mode+' 重复文字与多段锚点',async t=>{
  const prereq=['prerequisite','existing','reverse'].includes(mode);
  const f=await fixture(t);
  const text='ABCDEF abc ABCDEF';
  const id=f.add(text,text),revision=f.db.getNode(id).revision;
  function link(from,to){
   if(mode==='direct')return f.db.create({parentId:id,sourceId:id,kind:'material',section:'answer',revision,from,to}).node.id;
   const targetId=f.add('target');
   if(mode==='existing')new CardRelations(f.db).addRelated(id,targetId,'child');
   if(mode==='reverse')new CardRelations(f.db).addRelated(id,targetId,'parent');
   if(prereq)f.s.setPrerequisite({id,prerequisiteId:targetId,mode:'require'});
   f.db.setDirectedHighlight({sourceId:id,targetId,from,to,section:'answer',revision,
    ...(prereq?{prerequisite:'child'}:{relation:'child'})});
   return targetId;
  }
  const first=link(0,6),second=link(11,17);
  const snapshot=()=>[first,second].map(target=>f.db.anchors(id).find(r=>r.id===target)?.anchor);
  if(!prereq)f.db.save({id,revision,content:text,answer:'ABCxDEF abc ABCDEF'});
  const original=snapshot();
  const ranges=prereq?[[[0,6]],[[11,17]]]:[[[0,3],[4,7]],[[12,18]]];
  const check=(offset,section)=>{
   const found=snapshot();
   assert.deepEqual(found.map(a=>a?.ranges?.map(r=>[r.start,r.end])),ranges.map(r=>r.map(([s,e])=>[s+offset,e+offset])));
   for(const a of found){assert.equal(a.section,section);assert.equal(a.quote,'ABCDEF');}
   if(mode==='reverse'){
    for(const target of [first,second]){
     const roles=new CardRelations(f.db).tree(id,'related').rows.filter(r=>r.id===target).map(r=>r.role).sort();
     assert.deepEqual(roles,section==='answer'?['parent']:['child','parent']);
    }
   }
  };
  check(0,'answer');
  const change=f.s.changeKind(id,kind);
  check(text.length+sep.length,'question');
  f.s.undoChangeKind(change.kindChangeUndo);
  assert.deepEqual(snapshot(),original);
  f.s.changeKind(id,kind);
  await f.open();
  check(text.length+sep.length,'question');
  f.s.changeKind(id,'cloze');
  check(text.length+sep.length,'question');
 });
 for(const mode of ['text','empty','whitespace','attachments'])test(kind+' '+mode+' 合并、原撤销、重开、主动转回',async t=>{
  const f=await fixture(t),id=f.add('正文',mode==='text'?'答案':mode==='whitespace'?' \n\t':'');
  if(mode==='attachments'){
   const file=join(f.dir,'one.png');
   writeFileSync(file,Buffer.from(png,'base64'));
   const asset=importAsset(f.db,file);
   const part=labels=>({text:'\ufffc'.repeat(labels.length),objects:labels.map((display,at)=>({
    at,embed:{assetId:asset.id,display,boxes:[],mask:null},
   }))});
   const documents={content:part(['front.png']),answer:part(['one.png','two.png'])};
   f.db.save({id,revision:f.db.getNode(id).revision,content:documents.content.text,answer:documents.answer.text,documents});
  }
  const old=f.read(id),change=f.s.changeKind(id,kind),merged=f.read(id);
  assert.equal(merged.content,old.content+(mode==='empty'?'':sep+old.answer));
  assert.equal(merged.answer,'');
  if(mode==='attachments'){
   assert.deepEqual(merged.documents.answer,{text:'',objects:[]});
   assert.deepEqual(merged.documents.content.objects.map(x=>[x.at,x.embed.display]),[[0,'front.png'],[8,'one.png'],[9,'two.png']]);
  }
  f.s.undoChangeKind(change.kindChangeUndo);
  assert.deepEqual(f.read(id),old);
  f.s.changeKind(id,kind);
  await f.open();
  assert.deepEqual(f.read(id),merged);
  const back=f.s.changeKind(id,'cloze');
  assert.deepEqual(f.read(id),merged);
  assert.equal(f.s.nodeState(id).reviewEnabled,false);
  f.s.undoChangeKind(back.kindChangeUndo);
  assert.deepEqual(f.read(id),merged);
 });
}
