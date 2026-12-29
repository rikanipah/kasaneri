const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,existsSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {Repository,importVault,importAsset,makeAnchor,locateAnchor,snapshotsToPrune}=require('../dist/storage-test.cjs');
const parent=os.tmpdir();mkdirSync(parent,{recursive:true});
function repo(){return new Repository(mkdtempSync(join(parent,'db-')));}
function folder(db,title='资料'){return db.create({kind:'folder',title}).node;}

test('card search finds title fragments and preserves full-text matches',()=>{
 const db=repo();
 try{
  const parentId=folder(db,'摩尔').id;
  const title=db.create({kind:'topic',title:'质量摩尔浓度',parentId}).node;
  const body=db.create({kind:'topic',title:'0日本語',parentId}).node;
  db.save({id:body.id,revision:0,content:'摩尔 concentration',answer:''});
  assert.deepEqual(db.search('摩尔').map(card=>card.id),[title.id,body.id]);
  assert.deepEqual(db.search('日本語').map(card=>card.id),[body.id]);
  assert.deepEqual(db.search('浓度 质量').map(card=>card.id),[title.id]);
  db.remove(title.id);
  assert.deepEqual(db.search('摩尔').map(card=>card.id),[body.id]);
 }finally{db.close();}
});

test('pasting a whole highlight moves its subtree atomically and restores destination anchors on undo',()=>{
 const db=repo();
 try{
  const sourceFolder=folder(db,'原牌组'),targetFolder=folder(db,'新牌组');
  const source=db.create({kind:'topic',parentId:sourceFolder.id,content:'要转移的高亮\n原文保留'}).node;
  const target=db.create({kind:'topic',parentId:targetFolder.id,content:'旧标记\n目标后文',answer:'原答案'}).node;
  const quote='要转移的高亮';
  const child=db.create({kind:'material',parentId:source.id,from:0,to:quote.length,revision:source.revision}).node;
  const nested=db.create({kind:'cloze',parentId:child.id,content:'原检测题',answer:'原检测答案'}).node;
  const existing=db.create({kind:'material',parentId:target.id,from:0,to:3,revision:target.revision}).node;
  const linked=db.create({kind:'topic',parentId:targetFolder.id,title:'定向关联'}).node;
  db.setDirectedHighlight({sourceId:target.id,targetId:linked.id,from:0,to:3,section:'question',revision:target.revision});
  const directed=()=>db.anchors(target.id).find(entry=>entry.id===linked.id)?.anchor;
  const oldDirected=directed();
  const payload={childId:child.id,sourceId:source.id,sourceSection:'question',targetId:target.id,targetRevision:target.revision,
    section:'question',from:0,to:3,document:{text:quote,objects:[]},expectedDocument:target.documents.content};
  assert.throws(()=>db.pasteHighlight({...payload,targetId:nested.id,targetRevision:nested.revision,from:0,to:0,
    expectedDocument:nested.documents.content}),/下级/);
  assert.equal(db.getNode(nested.id).content,nested.content);
  const result=db.pasteHighlight(payload);
  assert.equal(db.getNode(source.id).content,source.content);
  assert.equal(db.getNode(target.id).content,quote+'\n目标后文');
  assert.equal(db.getNode(target.id).answer,target.answer);
  assert.equal(directed(),undefined);
  assert.equal(db.getNode(child.id).parentId,target.id);
  assert.equal(db.getNode(child.id).sourceId,target.id);
  assert.equal(db.getNode(child.id).anchor.quote,quote);
  assert.equal(db.getNode(nested.id).parentId,child.id);
  assert.equal(db.getNode(nested.id).folderId,targetFolder.id);
  assert.throws(()=>db.pasteHighlight(payload),/原高亮已变化/);
  db.setDirectedHighlight({sourceId:target.id,targetId:linked.id,from:0,to:quote.length,section:'question',revision:result.revision});
  assert.throws(()=>db.undoHighlightPaste(result.undo),/已变化/);
  assert.equal(db.getNode(child.id).parentId,target.id);
  assert.equal(db.getNode(target.id).content,quote+'\n目标后文');
  db.removeHighlight({id:linked.id,sourceId:target.id});
  db.undoHighlightPaste(result.undo);
  assert.deepEqual(db.getNode(child.id).anchor,child.anchor);
  assert.equal(db.getNode(child.id).parentId,source.id);
  assert.equal(db.getNode(nested.id).folderId,sourceFolder.id);
  assert.deepEqual(db.getNode(existing.id).anchor,existing.anchor);
  assert.deepEqual(directed(),oldDirected);
  assert.equal(db.getNode(target.id).content,target.content);
 }finally{db.close();}
});

test('extract / split card / attachment edit / undo are durable and revision-safe',()=>{
 const db=repo();
 try{
  const root=db.create({kind:'topic',title:'重复:/\\*?名',parentId:folder(db).id}).node;
  const content='第一段。\n\n需要记忆的定义。\n\n末尾。';
  const {revision}=db.save({id:root.id,revision:0,content,answer:''});
  const from=content.indexOf('需要'),to=from+'需要记忆的定义。'.length;
  const child=db.create({parentId:root.id,kind:'material',from,to,revision}).node;
  assert.equal(child.content,'需要记忆的定义。');assert.equal(child.parentId,root.id);
  assert.equal(locateAnchor(content,db.anchors(root.id)[0].anchor),from);
  assert.throws(()=>db.save({id:root.id,revision:0,content:'旧版',answer:''}),/其他位置修改/);
  const updated=db.save({id:child.id,revision:child.revision,content:child.content+' ![[asset:file]]',answer:''});
  assert.throws(()=>db.undoCreation(child.id),/先撤销正文/);
  db.save({id:child.id,revision:updated.revision,content:child.content,answer:''});
  assert.equal(db.undoCreation(child.id).parentId,root.id);
  assert.equal(db.getNode(child.id),null);assert.equal(db.anchors(root.id).length,0);
  const card=db.create({parentId:root.id,kind:'cloze',from,to,revision}).node;
  // 检测卡的正文就是选中内容，答案由使用者自己写（不再自动挖空）
  assert.equal(card.content,'需要记忆的定义。');assert.equal(card.answer,'');
  db.close();
  const reopened=new Repository(db.dataDir);assert.equal(reopened.getNode(card.id).answer,card.answer);reopened.close();
 }finally{try{db.close();}catch{}}
});

test('folder grouping, child-topic naming and cascading soft deletion of folders',()=>{
 const db=repo();try{
  const folder=db.create({kind:'folder',title:'文件夹'}).node;
  const root=db.create({kind:'topic',title:'同名',parentId:folder.id}).node;
  const child=db.create({kind:'topic',title:'同名',parentId:root.id}).node;
  const otherFolder=db.create({kind:'folder',title:'其他资料'}).node;
  const other=db.create({kind:'topic',title:'同名',parentId:otherFolder.id}).node;
  assert.notEqual(root.id,child.id);assert.notEqual(root.id,other.id);
  db.move(root.id,otherFolder.id);assert.equal(db.getNode(child.id).folderId,otherFolder.id);
  db.move(root.id,folder.id);assert.deepEqual(db.path(child.id).map(n=>n.title),['文件夹','同名','同名']);
  assert.throws(()=>db.create({kind:'topic',title:'游离主题'}),/文件夹/);
  assert.throws(()=>db.move(root.id,null),/文件夹/);
  assert.throws(()=>db.move(root.id,child.id),/文件夹/);
  db.rename(child.id,'可用:/?*真实标题');assert.equal(db.getNode(child.id).title,'可用:/?*真实标题');
  // 1.121：删文件夹＝文件夹和里面所有内容一起进垃圾桶（不再是「子项上移到上级」）
  db.remove(folder.id);
  assert.equal(db.getNode(folder.id),null);assert.equal(db.getNode(root.id),null);assert.equal(db.getNode(child.id),null);
  assert.ok(db.trashList().some(item=>item.nodeId===folder.id&&item.childCount===2),'文件夹进垃圾桶并记下一起删掉的子项');
  assert.equal(db.query('SELECT parent_id FROM nodes WHERE id=?').get(other.id).parent_id,otherFolder.id,'别的文件夹不受影响');
  // 恢复文件夹：整棵子树一起回来，树形与标题原样保留
  db.trashRestore(folder.id);
  assert.equal(db.getNode(folder.id).title,'文件夹');assert.equal(db.getNode(root.id).parentId,folder.id);
  assert.equal(db.getNode(child.id).parentId,root.id);assert.equal(db.getNode(child.id).title,'可用:/?*真实标题');
  assert.deepEqual(db.path(child.id).map(n=>n.title),['文件夹','同名','可用:/?*真实标题']);
  assert.equal(db.trashList().length,0);assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
  // 删除单张卡片仍然只影响它自己
  db.remove(child.id);assert.equal(db.getNode(child.id),null);assert.ok(db.getNode(root.id));
  // 先前单独删除的两批不能因清除文件夹而丢失。再逐项清除，不留悬空引用。
  db.remove(root.id);db.remove(folder.id);db.trashPurge(folder.id);
  assert.deepEqual(new Set(db.trashList().map(row=>row.nodeId)),new Set([root.id,child.id]));
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
  db.trashPurge(root.id);assert.ok(db.trashGet(child.id));db.trashPurge(child.id);
  assert.equal(db.query('SELECT count(*) n FROM nodes WHERE id IN (?,?,?)').get(folder.id,root.id,child.id).n,0);
  assert.equal(db.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
 }finally{db.close();}
});

test('import reads once, retains bodies / hierarchy / QA, deduplicates media and rewrites links',()=>{
 const vault=mkdtempSync(join(parent,'vault-'));mkdirSync(join(vault,'.obsidian/plugins/leafloop-tree'),{recursive:true});
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+vrWsAAAAASUVORK5CYII=','base64');
 writeFileSync(join(vault,'pic.png'),png);
 writeFileSync(join(vault,'.obsidian/plugins/leafloop-tree/data.json'),JSON.stringify({folders:[{id:'f',title:'资料'}],nodes:[]}));
 const fm=(id,title,parentId,type,extra='')=>`---\n渐进阅读编号: "${id}"\n渐进阅读标题: "${title}"\n渐进阅读父级编号: ${parentId?'"'+parentId+'"':'null'}\n渐进阅读类型: ${type}\n${extra}---\n`;
 const body='正文\n\n![[pic.png]]\n\n[[002|卡片]]\n';
 writeFileSync(join(vault,'001.md'),fm('001','材料:/名',null,'topic','渐进阅读目录: f\n')+body);
 writeFileSync(join(vault,'002.md'),fm('002','检测','001','cloze')+'<!-- irtree-card -->\n问题\n\n<!-- irtree-answer -->\n答案');
 const before=readFileSync(join(vault,'001.md'),'utf8');
 const db=repo();try{
  const result=importVault(db,vault);assert.equal(result.count,3);
  assert.equal(db.getNode('001').parentId,'folder:f');assert.equal(db.getNode('002').answer,'答案');
  assert.match(db.getNode('001').content,/!\[\[asset:[a-f0-9]{64}\]\]/);
  assert.equal(importAsset(db,join(vault,'pic.png')).size,png.length);
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM assets').get().n,1);
  assert.equal(importVault(db,vault).count,0);assert.equal(readFileSync(join(vault,'001.md'),'utf8'),before);
 }finally{db.close();}
});

test('extensionless WebP imports as an image and repairs a deduplicated generic MIME entry',()=>{
 const db=repo();
 try{
  const file=join(db.dataDir,'anki-image.unknown');
  const webp=Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA','base64');
  writeFileSync(file,webp);
  const asset=importAsset(db,file);
  assert.equal(asset.mime,'image/webp');
  db.query("UPDATE assets SET mime='application/octet-stream' WHERE id=?").run(asset.id);
  assert.equal(importAsset(db,file).id,asset.id);
  assert.equal(db.getAsset(asset.id).mime,'image/webp');
  assert.deepEqual(readFileSync(join(db.dataDir,'assets',asset.relativePath)),webp);
 }finally{db.close();}
});

test('keyset pages contain metadata only and stable complete ordering',()=>{
 const db=repo();try{
  const nodes=Array.from({length:401},(_,i)=>({id:String(i).padStart(4,'0'),parentId:null,sourceId:null,kind:'topic',title:'材料'+i,
   content:'不应加载的正文'.repeat(100),answer:'',anchor:null,position:i}));
  db.importData(nodes,'test');let cursor=null,ids=[];
  const roots=db.children({}).items;assert.equal(roots.length,1);assert.equal(roots[0].kind,'folder');
  do{const page=db.children({parentId:roots[0].id,cursor,limit:150});for(const row of page.items){assert.equal(row.content,undefined);ids.push(row.id);}cursor=page.cursor;}while(cursor);
  assert.equal(ids.length,401);assert.equal(new Set(ids).size,401);assert.equal(db.search('材料').length,40);
 }finally{db.close();}
});

test('future review state survives edits and renames; deletion suspends review without erasing history',()=>{
 const db=repo();try{
  const root=db.create({kind:'topic',title:'主题',parentId:folder(db).id}).node;
  const revision=db.save({id:root.id,revision:0,content:'问题的答案',answer:''}).revision;
  const card=db.create({kind:'cloze',parentId:root.id,from:3,to:5,revision}).node;
  const state=JSON.stringify({stability:4.3,difficulty:5.2,reps:7});
  db.db.prepare('INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,updated_at) VALUES(?,?,?,?,?,?)')
   .run(card.id,'fsrs','test-interface',state,10000,1);
  db.db.prepare('INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state) VALUES(?,?,?,?,?,?,?)')
   .run('event-one',card.id,1,3,'test-interface','{}',state);
  db.save({id:card.id,revision:card.revision,content:'改写问题',answer:'改写答案'});db.rename(card.id,'换名');
  assert.equal(db.db.prepare('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state,state);
  db.remove(card.id);assert.equal(db.db.prepare('SELECT enabled FROM review_cards WHERE node_id=?').get(card.id).enabled,0);
  assert.equal(db.db.prepare('SELECT count(*) n FROM review_log WHERE node_id=?').get(card.id).n,1);
 }finally{db.close();}
});

test('backup retention sorts legacy and current names by snapshot time and skips other folders',()=>{
 const oldest='Kasaneri-快照-2026-11-01T00-00-00-000Z';
 const middle='Leafloop-快照-2026-11-02T00-00-00-000Z';
 const newest='IncrementalReading-快照-2026-11-03T00-00-00-000Z-Ab1cDe';
 const names=[oldest,newest,middle,'我的资料','import-backup-2026-11-01','Leafloop-快照-临时','Kasaneri-快照-手动备份'];
 assert.deepEqual(snapshotsToPrune(names,2),[oldest]);
 assert.deepEqual(snapshotsToPrune(names,1),[oldest,middle]);
 assert.deepEqual(snapshotsToPrune(names,9),[]);
 assert.deepEqual(snapshotsToPrune(names,0),[]);
 assert.deepEqual(snapshotsToPrune(names,-3),[]);
 assert.deepEqual(snapshotsToPrune([],3),[]);
 assert.deepEqual(snapshotsToPrune([oldest],1),[]);
});

test('默认文件夹叫「默认」：忽略旧设置且无改名通道，旧「未归类」自动迁移，手动改名不被覆盖',()=>{
 const db=new Repository(join(mkdtempSync(join(os.tmpdir(),'default-name-')),'library'));
 try{
  db.setSetting('studySettings',{defaultFolderName:'收件箱'});
  assert.equal(db.ensureDefaultFolder(),'folder:unfiled');
  assert.equal(db.getNode('folder:unfiled').title,'默认');
  db.query("UPDATE nodes SET title='未归类' WHERE id='folder:unfiled'").run();
  db.ensureDefaultFolder();
  assert.equal(db.getNode('folder:unfiled').title,'默认','旧「未归类」迁移至固定名称');
  db.query("UPDATE nodes SET title='我自己改的' WHERE id='folder:unfiled'").run();
  db.ensureDefaultFolder();
  assert.equal(db.getNode('folder:unfiled').title,'我自己改的','手动改名保留');
  assert.equal(db.renameDefaultFolder,undefined);
 }finally{db.close();}
});

test('附件管理：未引用附件可移到回收站并恢复，彻底删除后文件消失',()=>{
 const dir=join(mkdtempSync(join(os.tmpdir(),'asset-trash-')),'library');
 const db=new Repository(dir);
 try{
  const folder=db.ensureDefaultFolder();
  const used={id:'used-asset',filename:'used.png',mime:'image/png',size:3,relativePath:'used.png'};
  const spare={id:'spare-asset',filename:'spare.png',mime:'image/png',size:5,relativePath:'spare.png'};
  mkdirSync(join(dir,'assets'),{recursive:true});
  writeFileSync(join(dir,'assets','used.png'),'abc');
  writeFileSync(join(dir,'assets','spare.png'),'12345');
  db.registerAsset(used);db.registerAsset(spare);
  db.create({kind:'topic',parentId:folder,title:'引用附件',content:'![[asset:used-asset]]'});
  const usage=db.assetUsage();
  assert.equal(usage.unused,1);assert.equal(usage.items[0].id,'spare-asset');
  const moved=db.trashUnusedAssets();
  assert.equal(moved.moved,1);assert.equal(moved.bytes,5);
  assert.equal(db.getAsset('spare-asset')??null,null);
  assert.equal(db.trashedAssets().length,1);
  assert.equal(db.assetUsage().unused,0);
  db.restoreAsset('spare-asset');
  assert.ok(db.getAsset('spare-asset'));assert.equal(db.trashedAssets().length,0);
  db.trashUnusedAssets();db.purgeTrashedAsset('spare-asset');
  assert.equal(db.trashedAssets().length,0);
  assert.equal(existsSync(join(dir,'assets','spare.png')),false);
  assert.ok(existsSync(join(dir,'assets','used.png')));
 }finally{db.close();}
});

test('asset trash rolls back the whole batch when a registry delete fails',()=>{
 const root=mkdtempSync(join(os.tmpdir(),'asset-rollback-')),db=new Repository(join(root,'library'));
 try{
  const active=join(db.dataDir,'assets');
  mkdirSync(active,{recursive:true});
  for(const [id,bytes] of [['first','first'],['second','two']]){
   writeFileSync(join(active,id+'.txt'),bytes);
   db.registerAsset({id,filename:id+'.txt',mime:'text/plain',size:bytes.length,relativePath:id+'.txt'});
  }
  db.db.exec("CREATE TRIGGER reject_second_asset BEFORE DELETE ON assets WHEN OLD.id='second' BEGIN SELECT RAISE(ABORT,'fixture delete rejected'); END");
  assert.throws(()=>db.trashUnusedAssets(),/fixture delete rejected/);
  assert.equal(readFileSync(join(active,'first.txt'),'utf8'),'first');
  assert.equal(readFileSync(join(active,'second.txt'),'utf8'),'two');
  assert.ok(db.getAsset('first'));
  assert.ok(db.getAsset('second'));
  assert.deepEqual(db.trashedAssets(),[]);
  db.db.exec('DROP TRIGGER reject_second_asset');
  assert.equal(db.trashUnusedAssets().moved,2);
 }finally{db.close();require('node:fs').rmSync(root,{recursive:true,force:true});}
});

test('asset restore keeps different live bytes and purge preserves the archived file when saving the manifest fails',()=>{
 const {rmdirSync}=require('node:fs'),root=mkdtempSync(join(os.tmpdir(),'asset-conflict-')),db=new Repository(join(root,'library'));
 try{
  const active=join(db.dataDir,'assets'),trash=join(db.trashDir,'assets');
  mkdirSync(active,{recursive:true});
  const asset={id:'fixture',filename:'asset.txt',mime:'text/plain',size:3,relativePath:'asset.txt'};
  const livePath=join(active,asset.relativePath);
  writeFileSync(livePath,'old');db.registerAsset(asset);db.trashUnusedAssets();
  const entries=()=>JSON.parse(readFileSync(join(trash,'manifest.json'),'utf8'));
  const archived=join(trash,entries()[0].trashName);
  db.db.exec("CREATE TRIGGER reject_restore BEFORE INSERT ON assets BEGIN SELECT RAISE(ABORT,'fixture restore rejected'); END");
  assert.throws(()=>db.restoreAsset(asset.id),/fixture restore rejected/);
  assert.equal(existsSync(livePath),false);
  assert.equal(readFileSync(archived,'utf8'),'old');
  assert.equal(entries().length,1);
  db.db.exec('DROP TRIGGER reject_restore');
  writeFileSync(livePath,'new');db.registerAsset(asset);
  assert.throws(()=>db.restoreAsset(asset.id),/不同|different/);
  assert.equal(readFileSync(livePath,'utf8'),'new');
  assert.equal(readFileSync(archived,'utf8'),'old');
  const temporary=join(trash,'manifest.json.tmp');mkdirSync(temporary);
  assert.throws(()=>db.purgeTrashedAsset(asset.id));
  assert.equal(readFileSync(archived,'utf8'),'old');
  assert.equal(entries().length,1);
  rmdirSync(temporary);
  writeFileSync(livePath,'old');
  assert.equal(db.trashUnusedAssets().moved,1);
  assert.equal(entries().length,1);
  assert.equal(existsSync(livePath),false);
  assert.equal(db.restoreAsset(asset.id),true);
  assert.equal(existsSync(archived),false);
  assert.equal(db.trashedAssets().length,0);
 }finally{db.close();require('node:fs').rmSync(root,{recursive:true,force:true});}
});

test('an interrupted asset move reconciles on reopening and keeps a later card reference recoverable',()=>{
 const {rmSync}=require('node:fs'),root=mkdtempSync(join(os.tmpdir(),'asset-interrupt-'));
 const library=join(root,'library');
 let db=new Repository(library);
 try{
  const live=join(library,'assets'),trash=join(db.trashDir,'assets'),pending=join(trash,'pending.json'),manifest=join(trash,'manifest.json');
  mkdirSync(live,{recursive:true});mkdirSync(trash,{recursive:true});
  const asset={id:'pending-fixture',filename:'file.txt',mime:'text/plain',size:3,relativePath:'file.txt'};
  const entry={...asset,trashedAt:Date.now(),trashName:'fixture-file.txt'};
  const active=join(live,asset.relativePath),archive=join(trash,entry.trashName);
  const stage=()=>{
   writeFileSync(active,'abc');writeFileSync(archive,'abc');
   writeFileSync(pending,JSON.stringify({kind:'trash',moves:[{entry,sourcePath:asset.relativePath,reuse:false}]}));
  };
  db.registerAsset(asset);stage();
  writeFileSync(manifest,JSON.stringify([entry]));
  db.close();db=new Repository(library);
  assert.deepEqual(db.trashedAssets(),[]);
  assert.equal(readFileSync(active,'utf8'),'abc');
  assert.equal(existsSync(archive),false);
  stage();
  db.query('DELETE FROM assets WHERE id=?').run(asset.id);
  db.close();db=new Repository(library);
  assert.equal(db.trashedAssets()[0].id,asset.id);
  assert.equal(existsSync(active),false);
  assert.equal(readFileSync(archive,'utf8'),'abc');
  const folder=db.ensureDefaultFolder();
  db.create({kind:'topic',parentId:folder,title:'Reference',content:'![[asset:pending-fixture]]'});
  assert.throws(()=>db.purgeTrashedAsset(asset.id),/仍被卡片引用/);
  assert.equal(readFileSync(archive,'utf8'),'abc');
  assert.equal(db.restoreAsset(asset.id),true);
  assert.equal(readFileSync(active,'utf8'),'abc');
  assert.equal(existsSync(archive),false);
  assert.equal(existsSync(pending),false);
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
