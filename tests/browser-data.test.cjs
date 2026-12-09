const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync}=require('node:fs'),{tmpdir}=require('node:os'),{join}=require('node:path');
const {Repository,CardCatalog,parseBuildIdentity}=require('../dist/storage-test.cjs');

test('browser picker enforces source exclusion, scope, card kind and current placement',()=>{
 const db=new Repository(mkdtempSync(join(tmpdir(),'browser-pick-')));
 try{
  const folder=db.create({kind:'folder',title:'root'}).node;
  const parent=db.create({kind:'topic',parentId:folder.id,title:'parent'}).node;
  const source=db.create({kind:'topic',parentId:parent.id,title:'source'}).node;
  const sibling=db.create({kind:'cloze',parentId:parent.id,title:'sibling'}).node;
  const child=db.create({kind:'material',parentId:source.id,title:'child'}).node;
  const catalog=new CardCatalog(db);
  const list=(scope,kind='related',nodeIds)=>catalog.list({pick:{sourceId:source.id,kind,scope},nodeIds}).items.map(row=>row.id);
  assert.deepEqual(list('parent'),[parent.id]);
  assert.deepEqual(list('sibling'),[sibling.id]);
  assert.deepEqual(list('child'),[child.id]);
  assert.equal(list('all').includes(source.id),false);
  assert.deepEqual(new Set(list('all','memory')),new Set([parent.id,sibling.id,child.id]));
  db.move(sibling.id,folder.id);
  assert.deepEqual(list('sibling','related',[sibling.id]),[],'确定时按当前归属复核');
  db.remove(child.id);
  assert.deepEqual(list('child'),[]);
 }finally{db.close();}
});

test('build identity requires a clean manifest with valid commit, digest and schema',()=>{
 const build={commit:'a'.repeat(40),digest:'b'.repeat(64),schema:30};
 assert.deepEqual(parseBuildIdentity(build),build);
 for(const invalid of [null,{}, {...build,dirty:true},{...build,commit:'unknown'},{...build,digest:'invalid'},{...build,schema:-1}])
  assert.equal(parseBuildIdentity(invalid),null);
});


test('browser card tree removes folders and projects filtered ancestry without changing actual parents',()=>{
 const db=new Repository(mkdtempSync(join(tmpdir(),'browser-tree-')));
 try{
  const folder=db.create({kind:'folder',title:'folder'}).node;
  const sub=db.create({kind:'folder',parentId:folder.id,title:'sub'}).node;
  const a=db.create({kind:'topic',parentId:folder.id,title:'tree-hit-a',content:'body'}).node;
  const hidden=db.create({kind:'material',parentId:a.id,title:'hidden',content:'body'}).node;
  const c=db.create({kind:'cloze',parentId:hidden.id,title:'tree-hit-c',content:'question',answer:'answer'}).node;
  const d=db.create({kind:'topic',parentId:sub.id,title:'tree-hit-d',content:'body'}).node;
  const catalog=new CardCatalog(db),branches=catalog.tree({query:'tree-hit'});
  const group=id=>branches.find(branch=>branch.parentId===id)?.items??[];
  assert.deepEqual(new Set(group(null).map(node=>node.id)),new Set([a.id,d.id]));
  assert.deepEqual(group(a.id).map(node=>node.id),[c.id]);
  assert.equal(group(a.id)[0].parentId,hidden.id,'drag actions retain the actual directory parent');
  assert.equal(group(null).find(node=>node.id===a.id).hasChildren,true);
  assert.equal(group(a.id)[0].hasChildren,false);
  assert.equal(branches.flatMap(branch=>branch.items).some(node=>node.kind==='folder'||'content' in node),false);
  const pick=catalog.tree({pick:{sourceId:a.id,kind:'memory',scope:'all'}});
  assert.deepEqual(new Set(pick.flatMap(branch=>branch.items).map(node=>node.id)),new Set([hidden.id,c.id,d.id]));
  db.remove(c.id);
  assert.equal(catalog.tree({query:'tree-hit'}).flatMap(branch=>branch.items).some(node=>node.id===c.id),false);
 }finally{db.close();}
});
