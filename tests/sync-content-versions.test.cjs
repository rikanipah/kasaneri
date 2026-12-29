const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync,mkdirSync,writeFileSync}=require('node:fs'),os=require('node:os');
const {createHash}=require('node:crypto');
const {join,resolve}=require('node:path');
const {ContentJournal,Repository,StudyService,chooseContentVersion,inspectContentVersions,makeContentVersion,mergeContentVersions}=require('../dist/storage-test.cjs');

const nodeId='1000';
const original={
  kind:'cloze',parentId:'10',sourceId:null,title:'条目',content:'原题',answer:'原答案',anchor:null,position:2,priority:null,
};
const deck={id:'10',parentId:null,sourceId:null,kind:'folder',title:'牌组',content:'',answer:'',anchor:null,position:1};

test('数据库按页比较版本号，只取缺少的版本',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const folder=mkdtempSync(join(root,'content-transfer-'));
  const first=new Repository(join(folder,'first')),second=new Repository(join(folder,'second'));
  try{
    for(const db of [first,second])db.importData([deck,{...original,id:nodeId}],'content-fixture');
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();
    first.rename(nodeId,'对端新名称');
    const [change]=a.captureDirty();
    const fetched=[];
    let after=null;
    do{
      const page=a.listVersionIds(after,1);
      const missing=b.missingVersionIds(page.ids);
      fetched.push(...missing);
      b.receive(a.readVersions(missing));
      after=page.nextAfter;
    }while(after);
    assert.deepEqual(fetched,[change.id]);
    assert.deepEqual(b.missingVersionIds([change.id,change.id]),[]);
    assert.deepEqual(a.readVersions([change.id,change.id]),[change]);
    assert.equal(b.applyPending()[0].result.status,'applied');
    assert.equal(second.getNode(nodeId).title,'对端新名称');
    assert.throws(()=>a.listVersionIds('非法参数'),/分页参数无效/);
    assert.throws(()=>a.readVersions(Array(201).fill(change.id)),/编号批次无效/);
  }finally{first.close();second.close();}
});

test('两端都独立冲突，选择不同的一方时对端保留双方',()=>{
  const base=makeContentVersion(nodeId,[],original);
  const a=makeContentVersion(nodeId,[base.id],{...original,content:'改题'});
  const b=makeContentVersion(nodeId,[base.id],{...original,answer:'改答案',parentId:'20'});
  const versions=[b,base,a,b];
  const heads=inspectContentVersions(nodeId,versions).heads.map(version=>version.id);
  assert.deepEqual(heads,[a.id,b.id].sort());
  const first=chooseContentVersion(nodeId,versions,heads,a.id);
  const second=chooseContentVersion(nodeId,[a,base,b],heads,b.id);
  assert.equal(first.value.content,'改题');
  assert.equal(second.value.parentId,'20');
  assert.deepEqual(inspectContentVersions(nodeId,[...versions,first]).heads,[first]);
  const dispute=[...versions,first,second];
  const disputed=inspectContentVersions(nodeId,dispute).heads.map(version=>version.id);
  assert.deepEqual(disputed,[first.id,second.id].sort());
    assert.throws(()=>chooseContentVersion(nodeId,dispute,heads,a.id),/已经变化/);
  const final=chooseContentVersion(nodeId,dispute,disputed,second.id);
  assert.deepEqual(inspectContentVersions(nodeId,[final,...dispute]).heads,[final]);
});

test('删除和编辑都是版本，缺失的版本要先补齐',()=>{
  const base=makeContentVersion(nodeId,[],original);
  const removed=makeContentVersion(nodeId,[base.id],null);
  const edit=makeContentVersion(nodeId,[base.id],{...original,answer:'后改答案'});
  assert.deepEqual(inspectContentVersions(nodeId,[removed]).missing,[base.id]);
  const versions=[removed,base,edit];
  const heads=inspectContentVersions(nodeId,versions).heads.map(version=>version.id);
  assert.equal(chooseContentVersion(nodeId,versions,heads,removed.id).value,null);
    assert.throws(()=>inspectContentVersions(nodeId,[{...edit,value:original}]),/校验值/);
});

test('编辑中的卡片延后写回，期间保留本机文本作为已有版本',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const db=new Repository(mkdtempSync(join(root,'content-editing-')));
  try{
    db.importData([deck,{...original,id:nodeId}],'content-fixture');
    const journal=new ContentJournal(db);
    const base=journal.captureDirty().find(version=>version.nodeId===nodeId);
    const incoming=makeContentVersion(nodeId,[base.id],{...base.value,answer:'对端答案'});
    journal.receive([incoming]);
    assert.deepEqual(journal.applyPending(new Set([nodeId])),[{nodeId,result:{status:'pending',reason:'editing'}}]);
    const before=db.getNode(nodeId);
    assert.equal(before.answer,original.answer);
    db.save({id:nodeId,revision:before.revision,content:'本机草稿',answer:before.answer});
    const [conflict]=journal.applyPending();
    assert.equal(conflict.result.status,'conflict');
    assert.equal(db.getNode(nodeId).content,'本机草稿');
    assert.deepEqual(new Set(journal.inspect(nodeId).heads.map(({value})=>value.answer)),new Set([original.answer,'对端答案']));
  }finally{db.close();}
});

test('数据库重开也不丢记录，关闭重开后仍能查看差异与待处理选择',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const folder=mkdtempSync(join(root,'content-journal-'));
  const first=new Repository(join(folder,'first'));
  let second=new Repository(join(folder,'second'));
  try{
    first.importData([deck,{...original,id:nodeId}],'content-fixture');
    second.importData([deck,{...original,id:nodeId}],'content-fixture');
    const a=new ContentJournal(first);
    let b=new ContentJournal(second);
    const baseline=a.captureDirty().find(version=>version.nodeId===nodeId);
    assert.equal(b.captureDirty().find(version=>version.nodeId===nodeId).id,baseline.id);
    assert.deepEqual(a.captureDirty(),[]);
    const current=first.getNode(nodeId);
    first.save({id:nodeId,revision:current.revision,content:'电脑 A',answer:current.answer});
    second.rename(nodeId,'电脑 B');
    const [changeA]=a.captureDirty();
    // 电脑 B 还没发送，sync_content_dirty 里还有记录，所以对端版本相同也算两条内容改动到达。
    const changeB=makeContentVersion(nodeId,[baseline.id],{...baseline.value,title:'电脑 B'});
    assert.deepEqual(changeB.parents,[baseline.id]);
    assert.equal(second.query('SELECT count(*) n FROM sync_content_dirty WHERE node_id=?').get(nodeId).n,1);
    a.receive([changeB,changeB]);
    b.receive([changeA,changeB]);
    second.close();
    second=new Repository(join(folder,'second'));
    b=new ContentJournal(second);
    const expected=b.inspect(nodeId).heads.map(version=>version.id);
    assert.deepEqual(expected,[changeA.id,changeB.id].sort());
    // 两条独立未发送的改动：按 Anki 式合并上下版本，双方各自到达。
    assert.deepEqual(b.apply(nodeId),{status:'conflict',versionIds:expected});
    assert.equal(second.getNode(nodeId).title,'电脑 B');
    const chosen=b.choose(nodeId,expected,changeA.id);
    a.receive([chosen]);
    assert.deepEqual(a.inspect(nodeId).heads.map(version=>version.id),[chosen.id]);
    assert.deepEqual(a.apply(nodeId),{status:'applied',versionId:chosen.id});
    assert.deepEqual(b.apply(nodeId),{status:'applied',versionId:chosen.id});
    assert.equal(first.getNode(nodeId).content,'电脑 A');
    assert.equal(second.getNode(nodeId).title,original.title);
    assert.equal(second.getNode(nodeId).content,'电脑 A');
    assert.deepEqual(b.captureDirty(),[]);
  }finally{first.close();second.close();}
});

test('应用一条新版本，并让队列拒绝陈旧编辑，附件缺失时等待',async()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const folder=mkdtempSync(join(root,'content-apply-'));
  const db=new Repository(folder);
  try{
    db.importData([deck,{...original,id:nodeId}],'content-fixture');
    const study=await StudyService.create(db);
    study.setEnabled(nodeId,true);
    const review=()=>db.query('SELECT * FROM review_cards WHERE node_id=?').get(nodeId);
    const reading=()=>db.query('SELECT * FROM reading_state WHERE node_id=?').get(nodeId);
    const beforeReview=review(),beforeReading=reading(),beforeRevision=db.getNode(nodeId).revision;
    const journal=new ContentJournal(db);
    const baseline=journal.captureDirty().find(version=>version.nodeId===nodeId);
    const updated=makeContentVersion(nodeId,[baseline.id],{...original,title:'新标题',answer:'新答案'});
    const bytes=Buffer.from('fixture image');
    const id=createHash('sha256').update(bytes).digest('hex');
    const withAsset=makeContentVersion(nodeId,[updated.id],{...updated.value,content:'![[asset:'+id+'|320]]'});
    journal.receive([withAsset]);
    assert.deepEqual(journal.apply(nodeId),{status:'pending',reason:'history',ids:[updated.id]});
    journal.receive([updated]);
    assert.deepEqual(journal.apply(nodeId),{status:'pending',reason:'attachment',ids:[id]});
    assert.equal(db.getNode(nodeId).title,original.title);
    const relativePath=id+'.png';
    db.registerAsset({id,filename:'sample.png',mime:'image/png',size:bytes.length,relativePath});
    assert.deepEqual(journal.apply(nodeId),{status:'pending',reason:'attachment',ids:[id]});
    mkdirSync(join(folder,'assets'),{recursive:true});
    writeFileSync(join(folder,'assets',relativePath),bytes);
    assert.deepEqual(journal.apply(nodeId),{status:'applied',versionId:withAsset.id});
    assert.equal(db.getNode(nodeId).title,'新标题');
    assert.equal(db.getNode(nodeId).content,withAsset.value.content);
    assert.equal(db.getNode(nodeId).answer,'新答案');
    assert.deepEqual(review(),beforeReview);
    assert.deepEqual(reading(),beforeReading);
    assert.throws(()=>db.save({id:nodeId,revision:beforeRevision,content:'旧窗口草稿',answer:''}),/其他位置修改/);
    assert.deepEqual(journal.apply(nodeId),{status:'current',versionId:withAsset.id});
    assert.deepEqual(journal.captureDirty(),[]);
  }finally{db.close();}
});

test('先记录尚未发送的版本，再本地编辑；目录删除时不能白改内容',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const db=new Repository(mkdtempSync(join(root,'content-pending-')));
  try{
    db.importData([deck,{...original,id:nodeId}],'content-fixture');
    const journal=new ContentJournal(db);
    const baseline=journal.captureDirty().find(version=>version.nodeId===nodeId);
    const move=makeContentVersion(nodeId,[baseline.id],{...original,parentId:'20'});
    journal.receive([move]);
    assert.deepEqual(journal.apply(nodeId),{status:'pending',reason:'parent',ids:['20']});
    const removed=makeContentVersion(nodeId,[move.id],null);
    db.rename(nodeId,'尚未记录的本地改名');
    journal.receive([removed]);
    const pending=journal.apply(nodeId);
    assert.equal(pending.status,'conflict');
    assert.ok(pending.versionIds.includes(removed.id));
    assert.equal(db.getNode(nodeId).title,'尚未记录的本地改名');
    assert.equal(db.getNode(nodeId).parentId,deck.id);
  }finally{db.close();}
});

test('同步移动分支与新建摘录，不能让摘录比来源还新',async()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const folder=mkdtempSync(join(root,'content-structure-'));
  const first=new Repository(join(folder,'first'));
  let second=new Repository(join(folder,'second'));
  try{
    const child={...original,id:'1001',kind:'material',parentId:nodeId,sourceId:nodeId,
      title:'已有子卡',content:'子卡正文',answer:'',position:3};
    for(const db of [first,second])db.importData([deck,{...original,id:nodeId},child],'content-fixture');
    const a=new ContentJournal(first);
    let b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();
    const target=first.create({kind:'folder',title:'新牌组',parentId:deck.id}).node;
    first.move(nodeId,target.id);
    const source=first.create({kind:'topic',parentId:target.id,title:'来源'}).node;
    const saved=first.save({id:source.id,revision:source.revision,content:'可摘录的原文',answer:''});
    const added=first.create({kind:'cloze',parentId:source.id,from:0,to:3,revision:saved.revision}).node;
    first.move(added.id,target.id);
    const independent=first.create({kind:'topic',parentId:deck.id,title:'独立卡'}).node;
    const versions=new Map(a.captureDirty().map(version=>[version.nodeId,version]));
    const outcomes=()=>new Map(b.applyPending().map(({nodeId,result})=>[nodeId,result]));
    b.receive([versions.get(nodeId),versions.get(added.id),versions.get(independent.id)]);
    assert.equal(outcomes().get(independent.id).status,'applied');
    assert.equal(second.getNode(independent.id).title,'独立卡');
    assert.deepEqual(outcomes().get(nodeId),{status:'pending',reason:'parent',ids:[target.id]});
    assert.equal(second.getNode(nodeId).folderId,deck.id);
    second.close();
    second=new Repository(join(folder,'second'));
    b=new ContentJournal(second);
    b.receive([versions.get(target.id)]);
    const withParent=outcomes();
    assert.equal(withParent.get(target.id).status,'applied');
    assert.equal(withParent.get(nodeId).status,'applied');
    assert.equal(second.getNode(nodeId).parentId,target.id);
    assert.equal(second.getNode(child.id).parentId,nodeId);
    assert.equal(second.getNode(child.id).folderId,target.id);

    assert.deepEqual(withParent.get(added.id),{status:'pending',reason:'source',ids:[source.id]});
    assert.equal(second.getNode(added.id),null);
    b.receive([versions.get(source.id)]);
    const withSource=outcomes();
    assert.equal(withSource.get(source.id).status,'applied');
    assert.equal(withSource.get(added.id).status,'applied');
    const inserted=second.getNode(added.id),expected=first.getNode(added.id);
    assert.equal(inserted.folderId,target.id);
    for(const key of ['id','parentId','sourceId','kind','title','content','answer']){
      assert.deepEqual(inserted[key],expected[key]);
    }
    // 锚点比较忽略 ranges：老数据没有这个字段，两边内容等价即可
    const flat=anchor=>anchor?{...anchor,ranges:undefined,stamp:undefined}:anchor;
    assert.deepEqual(flat(inserted.anchor),flat(expected.anchor));
    assert.equal(b.apply(added.id).status,'current');
    b.receive([...versions.values()]);
    assert.deepEqual(b.applyPending(),[]);
    assert.deepEqual(b.captureDirty(),[]);
    await StudyService.create(second);
    assert.equal(second.query('SELECT enabled FROM review_cards WHERE node_id=?').get(added.id).enabled,0);
    assert.equal(second.query('SELECT enabled FROM reading_state WHERE node_id=?').get(added.id).enabled,1);
    assert.deepEqual(second.query('PRAGMA foreign_key_check').all(),[]);
  }finally{first.close();second.close();}
});

test('拒绝循环目录，并处理已彻底删除卡片的恢复',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const db=new Repository(mkdtempSync(join(root,'content-cycle-')));
  try{
    const branch={...deck,id:'20',parentId:deck.id,title:'子牌组'};
    db.importData([deck,branch,{...original,id:nodeId}],'content-fixture');
    const journal=new ContentJournal(db);
    const baseline=journal.captureDirty();
    const top=baseline.find(version=>version.nodeId===deck.id);
    const cycle=makeContentVersion(deck.id,[top.id],{...top.value,parentId:branch.id});
    journal.receive([cycle]);
    assert.deepEqual(journal.apply(deck.id),{status:'pending',reason:'cycle',ids:[branch.id]});
    assert.equal(db.getNode(deck.id).parentId,null);

    db.remove(nodeId);
    const tombstone=journal.captureDirty().find(version=>version.nodeId===nodeId);
    db.trashPurge(nodeId);
    const restore=makeContentVersion(nodeId,[tombstone.id],original);
    journal.receive([restore]);
    assert.deepEqual(journal.apply(nodeId),{status:'pending',reason:'restore'});
    assert.equal(db.getNode(nodeId),null);
    const [conflict]=journal.listConflicts(true).filter(item=>item.nodeId===nodeId);
    assert.equal(conflict.reason,'restore');
    assert.equal(conflict.headId,restore.id);
    assert.throws(()=>journal.resolveStructure({nodeId,headId:tombstone.id,childIds:[],choice:'recreate'}));
    const resolution=journal.resolveStructure({nodeId,headId:restore.id,childIds:[],choice:'keep-deleted'});
    assert.equal(resolution.status,'applied');
    assert.equal(db.getNode(nodeId),null);
    assert.equal(journal.listConflicts(true).some(item=>item.nodeId===nodeId),false);
    const newer=makeContentVersion(nodeId,[resolution.versionId],original);
    journal.receive([newer]);
    assert.deepEqual(journal.apply(nodeId),{status:'pending',reason:'restore'});
    const missing=makeContentVersion(nodeId,[newer.id],{...original,content:'[[asset:'+'a'.repeat(64)+']]'});
    journal.receive([missing]);
    const blocked=journal.resolveStructure({nodeId,headId:missing.id,childIds:[],choice:'recreate'});
    assert.equal(blocked.reason,'attachment');
    assert.equal(journal.apply(nodeId).reason,'attachment');
    assert.equal(db.getNode(nodeId),null);
    const ready=makeContentVersion(nodeId,[missing.id],original);
    journal.receive([ready]);
    const recreated=journal.resolveStructure({nodeId,headId:ready.id,childIds:[],choice:'recreate'});
    assert.equal(recreated.status,'applied');
    assert.equal(db.getNode(nodeId).content,original.content);
    assert.equal(journal.listConflicts(true).some(item=>item.nodeId===nodeId),false);
    assert.deepEqual(db.query('PRAGMA foreign_key_check').all(),[]);
  }finally{db.close();}
});

test('结构冲突可保留本机，或只删除父卡并同步子卡上移',()=>{
  for(const choice of ['local','incoming']){
    const db=new Repository(mkdtempSync(join(os.tmpdir(),'structure-conflict-')));
    try{
      const folder=db.create({kind:'folder',title:'测试牌组'}).node;
      const parent=db.create({kind:'topic',parentId:folder.id,title:'父卡',content:'本机正文'}).node;
      const child=db.create({kind:'topic',parentId:parent.id,title:'子卡',content:'子卡正文'}).node;
      const grandchild=db.create({kind:'cloze',parentId:child.id,title:'孙卡'}).node;
      const journal=new ContentJournal(db);
      const base=journal.captureDirty().find(version=>version.nodeId===parent.id);
      const tombstone=makeContentVersion(parent.id,[base.id],null);
      journal.receive([tombstone]);

      const [conflict]=journal.listConflicts(true);
      assert.equal(conflict.kind,'structure');
      assert.equal(conflict.reason,'children');
      assert.equal(conflict.headId,tombstone.id);
      assert.deepEqual(conflict.blockingCards,[{id:child.id,title:'子卡'}]);
      assert.deepEqual(conflict.preview,{
        local:{
          ancestors:[{id:folder.id,title:'测试牌组',kind:'folder'}],
          node:{id:parent.id,title:'父卡',kind:'topic'},
          children:[{id:child.id,title:'子卡',kind:'topic'}],
        },
        incoming:{action:'delete',node:null,targetAncestors:[],targetParentId:null},
        promotePreview:{
          destinations:[{
            target:{id:folder.id,title:'测试牌组',kind:'folder'},
            children:[{id:child.id,title:'子卡',kind:'topic'}],
          }],
        },
      });
      const input={nodeId:parent.id,headId:conflict.headId,childIds:conflict.ids,choice};
      assert.throws(()=>journal.resolveStructure({...input,headId:base.id}),/结构冲突已变化/);
      assert.throws(()=>journal.resolveStructure({...input,choice:'incoming',childIds:[]}),/结构冲突已变化/);
      assert.equal(db.getNode(child.id).parentId,parent.id);

      const result=journal.resolveStructure(input);
      assert.equal(result.status,'applied');
      assert.deepEqual(journal.listConflicts(true),[]);
      assert.deepEqual(journal.inspect(parent.id).heads[0].parents,[tombstone.id]);
      assert.equal(db.getNode(grandchild.id).parentId,child.id);
      assert.equal(db.getNode(child.id).content,'子卡正文');
      if(choice==='local'){
        assert.equal(db.getNode(parent.id).content,'本机正文');
        assert.equal(db.getNode(child.id).parentId,parent.id);
        assert.equal(journal.inspect(parent.id).heads[0].value.title,'父卡');
      }else{
        assert.equal(db.getNode(parent.id),null);
        assert.equal(db.getNode(child.id).parentId,folder.id);
        assert.equal(journal.inspect(child.id).heads[0].value.parentId,folder.id);
        assert.equal(journal.inspect(parent.id).heads[0].value,null);
        db.trashRestore(parent.id);
        assert.equal(db.getNode(child.id).parentId,parent.id);
      }
    }finally{db.close();}
  }
});

test('结构冲突预览覆盖顶层目录删除上移与层级成环，且只读不改库',()=>{
  const db=new Repository(mkdtempSync(join(os.tmpdir(),'structure-preview-')));
  try{
    const top=db.create({kind:'folder',title:'顶层目录'}).node;
    const subFolder=db.create({kind:'folder',parentId:top.id,title:'子目录'}).node;
    const card=db.create({kind:'topic',parentId:top.id,title:'顶层下卡片'}).node;
    const child=db.create({kind:'cloze',parentId:card.id,title:'下级检测卡'}).node;
    const journal=new ContentJournal(db);
    const captured=journal.captureDirty();
    const topBase=captured.find(version=>version.nodeId===top.id);
    const cardBase=captured.find(version=>version.nodeId===card.id);

    const topDelete=makeContentVersion(top.id,[topBase.id],null);
    const cycleMove=makeContentVersion(card.id,[cardBase.id],{
      ...cardBase.value,
      parentId:child.id,
    });
    journal.receive([topDelete,cycleMove]);

    db.db.exec('PRAGMA query_only=ON');
    const conflicts=journal.listConflicts(true);
    assert.deepEqual(journal.listConflicts(true),conflicts);
    assert.equal(db.query('PRAGMA query_only').get().query_only,1);
    const topConflict=conflicts.find(item=>item.nodeId===top.id);
    assert.equal(topConflict?.kind,'structure');
    assert.equal(topConflict.reason,'children');
    assert.deepEqual(topConflict.preview.local.ancestors,[]);
    assert.deepEqual(topConflict.preview.promotePreview.destinations,[
      {target:null,children:[{id:subFolder.id,title:'子目录',kind:'folder'}]},
      {target:{id:'folder:unfiled',title:'默认',kind:'folder'},children:[{id:card.id,title:'顶层下卡片',kind:'topic'}]},
    ]);
    assert.equal(db.getNode(top.id)?.id,top.id);
    assert.equal(db.getNode(card.id)?.parentId,top.id);

    const cycleConflict=conflicts.find(item=>item.nodeId===card.id);
    assert.equal(cycleConflict?.kind,'structure');
    assert.equal(cycleConflict.reason,'cycle');
    assert.equal(cycleConflict.preview.incoming.action,'update');
    assert.equal(cycleConflict.preview.incoming.targetParentId,child.id);
    assert.deepEqual(cycleConflict.preview.incoming.targetAncestors.map(node=>node.id),[top.id,card.id,child.id]);
    assert.equal(cycleConflict.preview.promotePreview,undefined);
  }finally{db.db.exec('PRAGMA query_only=OFF');db.close();}
});

test('目录删除等待子项，卡片可择机按版本恢复并保留待办暂停状态',async()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const folder=mkdtempSync(join(root,'content-trash-'));
  const first=new Repository(join(folder,'first')),second=new Repository(join(folder,'second'));
  try{
    for(const db of [first,second])db.importData([deck,{...original,id:nodeId}],'content-fixture');
    const study=await StudyService.create(second);
    study.setEnabled(nodeId,false);
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();
    first.remove(deck.id);
    const deletions=a.captureDirty();
    second.rename(nodeId,'本机修改');
    b.receive(deletions);
    const outcomes=()=>new Map(b.applyPending().map(({nodeId,result})=>[nodeId,result]));
    const blocked=outcomes();
    assert.deepEqual(blocked.get(deck.id),{status:'pending',reason:'children',ids:[nodeId]});
    assert.equal(blocked.get(nodeId).status,'conflict');
    assert.equal(second.getNode(nodeId).title,'本机修改');
    const [conflict]=b.listConflicts();
    const removed=conflict.versions.find(version=>version.value===null);
    const choice=b.choose(nodeId,conflict.versions.map(version=>version.id),removed.id);
    const deleted=outcomes();
    assert.equal(deleted.get(nodeId).status,'applied');
    assert.equal(deleted.get(deck.id).status,'applied');
    assert.equal(second.getNode(nodeId),null);
    assert.equal(second.trashGet(nodeId).title,'本机修改');
    assert.equal(second.query('SELECT enabled FROM reading_state WHERE node_id=?').get(nodeId).enabled,0);
    a.receive([...conflict.versions,choice]);
    assert.equal(a.applyPending().find(item=>item.nodeId===nodeId).result.status,'applied');
    first.trashRestore(deck.id);
    const restores=a.captureDirty();
    b.receive(restores.filter(version=>version.nodeId===nodeId));
    assert.deepEqual(outcomes().get(nodeId),{status:'pending',reason:'parent',ids:[deck.id]});
    b.receive(restores.filter(version=>version.nodeId===deck.id));
    assert.equal(outcomes().get(nodeId).status,'applied');
    assert.equal(second.getNode(nodeId).title,original.title);
    assert.equal(second.trashGet(nodeId),undefined);
    assert.equal(second.query('SELECT enabled FROM review_cards WHERE node_id=?').get(nodeId).enabled,0);
    assert.equal(second.query('SELECT enabled FROM reading_state WHERE node_id=?').get(nodeId).enabled,1);
    assert.deepEqual(second.query('PRAGMA foreign_key_check').all(),[]);
  }finally{first.close();second.close();}
});

test('同步转换卡片类型，保留复习历史，并按新类型决定是否可复习',async()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const folder=mkdtempSync(join(root,'content-kind-'));
  const first=new Repository(join(folder,'first')),second=new Repository(join(folder,'second'));
  try{
    for(const db of [first,second])db.importData([deck,{...original,id:nodeId}],'content-fixture');
    const remote=await StudyService.create(first),local=await StudyService.create(second);
    local.setEnabled(nodeId,true);
    const review=local.start();
    local.grade({sessionId:review.sessionId,token:review.item.token,revision:review.item.revision,rating:3});
    const memory=()=>({...second.query('SELECT state,due_at,enabled FROM review_cards WHERE node_id=?').get(nodeId)});
    const before=memory();
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();
    remote.changeKind(nodeId,'material');
    b.receive(a.captureDirty());
    assert.equal(b.apply(nodeId).status,'applied');
    assert.equal(second.getNode(nodeId).kind,'material');
    assert.deepEqual(memory(),{...before,enabled:0});
    assert.equal(second.query('SELECT enabled FROM reading_state WHERE node_id=?').get(nodeId).enabled,1);

    remote.changeKind(nodeId,'cloze');
    const changed=first.getNode(nodeId);
    first.save({id:nodeId,revision:changed.revision,content:changed.content,answer:''});
    b.receive(a.captureDirty());
    assert.equal(b.apply(nodeId).status,'applied');
    assert.equal(second.getNode(nodeId).kind,'cloze');
    assert.equal(second.query('SELECT study_ready FROM nodes WHERE id=?').get(nodeId).study_ready,1);
    assert.deepEqual(memory(),{...before,enabled:0});
    assert.equal(second.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(nodeId).n,1);
  }finally{first.close();second.close();}
});

function twoLibraries(prefix){
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const folder=mkdtempSync(join(root,prefix));
  const first=new Repository(join(folder,'first')),second=new Repository(join(folder,'second'));
  for(const db of [first,second])db.importData([deck,{...original,id:nodeId}],'content-fixture');
  return {first,second};
}

test('双方均收到回执，标题与正文并行修改仍保留两版，手选后收敛',()=>{
  const {first,second}=twoLibraries('content-merge-clean-');
  try{
    const a=new ContentJournal(first),b=new ContentJournal(second);
    const baseline=a.captureDirty().find(version=>version.nodeId===nodeId);
    assert.equal(b.captureDirty().find(version=>version.nodeId===nodeId).id,baseline.id);
    const current=first.getNode(nodeId);
    first.save({id:nodeId,revision:current.revision,content:'甲机改动',answer:current.answer});
    const [changeA]=a.captureDirty();
    second.rename(nodeId,'乙机改动');
    const [changeB]=b.captureDirty();
    // 两版都已发布，收据只标识传输进度。
    const publish=(journal,db,peer)=>{
      journal.acknowledge(peer,journal.indexId(),Number(db.query('SELECT max(seq) AS seq FROM sync_content_versions').get().seq));
      assert.equal(db.query('SELECT count(*) n FROM sync_content_dirty WHERE node_id=?').get(nodeId).n,0);
    };
    publish(a,first,'second');
    publish(b,second,'first');
    a.receive([changeB]);
    b.receive([changeA]);
    const heads=[changeA.id,changeB.id].sort();
    for(const journal of [a,b]){
      assert.deepEqual(journal.apply(nodeId),{status:'conflict',versionIds:heads});
      assert.deepEqual(journal.listConflicts()[0].versions.map(v=>v.id),heads);
      assert.equal(journal.applyPending()[0].result.status,'conflict');
    }
    assert.equal(first.getNode(nodeId).content,'甲机改动');
    assert.equal(second.getNode(nodeId).title,'乙机改动');
    assert.equal(second.getNode(nodeId).content,original.content);
    const expected=b.choose(nodeId,heads,changeA.id);
    assert.deepEqual(expected.parents,heads);
    assert.deepEqual(b.apply(nodeId),{status:'applied',versionId:expected.id});
    assert.equal(second.getNode(nodeId).content,'甲机改动');
    assert.equal(second.getNode(nodeId).title,original.title);
    assert.deepEqual(b.listConflicts(),[]);
    assert.deepEqual(b.inspect(nodeId).heads.map(v=>v.id),[expected.id]);
    a.receive([expected]);
    assert.deepEqual(a.apply(nodeId),{status:'applied',versionId:expected.id});
    assert.equal(first.getNode(nodeId).content,expected.value.content);
    a.receive([changeA,changeB,expected]);
    assert.deepEqual(a.applyPending(),[]);
    assert.deepEqual(a.captureDirty(),[]);
  }finally{first.close();second.close();}
});

test('只有一端未发送改动时，单方视为冲突，不自动合并',()=>{
  const {first,second}=twoLibraries('content-merge-dirty-');
  try{
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();
    b.captureDirty();
    const current=first.getNode(nodeId);
    first.save({id:nodeId,revision:current.revision,content:'甲机改动',answer:current.answer});
    const [changeA]=a.captureDirty();
    second.rename(nodeId,'乙机改动');
    assert.equal(second.query('SELECT count(*) n FROM sync_content_dirty WHERE node_id=?').get(nodeId).n,1);
    b.receive([changeA]);
    const outcome=b.apply(nodeId);
    assert.equal(outcome.status,'conflict');
    assert.equal(second.getNode(nodeId).title,'乙机改动');
    assert.equal(second.getNode(nodeId).content,original.content);
    const heads=b.inspect(nodeId).heads;
    assert.equal(heads.length,2);
    assert.ok(heads.some(version=>version.value.title==='乙机改动'));
    assert.ok(heads.some(version=>version.id===changeA.id));
    assert.deepEqual(b.listConflicts().map(item=>item.nodeId),[nodeId]);
  }finally{first.close();second.close();}
});

test('两端都有未发送改动时，双方都留冲突，可各自保留',()=>{
  const {first,second}=twoLibraries('content-merge-both-');
  try{
    const a=new ContentJournal(first),b=new ContentJournal(second);
    const baseline=a.captureDirty().find(version=>version.nodeId===nodeId);
    b.captureDirty();
    const remote=first.getNode(nodeId),local=second.getNode(nodeId);
    first.save({id:nodeId,revision:remote.revision,content:'甲机改动',answer:remote.answer});
    second.save({id:nodeId,revision:local.revision,content:'乙机改动',answer:local.answer});
    // 两端都还没发送，所以把对方的内容按同一个父版本送过来。
    const changeA=makeContentVersion(nodeId,[baseline.id],{...baseline.value,content:'甲机改动'});
    const changeB=makeContentVersion(nodeId,[baseline.id],{...baseline.value,content:'乙机改动'});
    b.receive([changeA]);a.receive([changeB]);
    const fromB=b.apply(nodeId),fromA=a.apply(nodeId);
    assert.equal(fromB.status,'conflict');
    assert.equal(fromA.status,'conflict');
    assert.deepEqual(fromB.versionIds.slice().sort(),fromA.versionIds.slice().sort());
    assert.equal(second.getNode(nodeId).content,'乙机改动');
    assert.equal(first.getNode(nodeId).content,'甲机改动');
    assert.equal(b.inspect(nodeId).heads.length,2);
    assert.equal(a.inspect(nodeId).heads.length,2);
    assert.deepEqual(b.captureDirty(),[]);
    assert.deepEqual(a.captureDirty(),[]);
  }finally{first.close();second.close();}
});

test('冲突里选择删除卡片，写删除版本，卡片进垃圾桶，冲突解决',()=>{
  const {first,second}=twoLibraries('content-discard-');
  try{
    const a=new ContentJournal(first),b=new ContentJournal(second);
    const baseline=a.captureDirty().find(version=>version.nodeId===nodeId);
    b.captureDirty();
    const changeA=makeContentVersion(nodeId,[baseline.id],{...baseline.value,content:'甲机改动'});
    const changeB=makeContentVersion(nodeId,[baseline.id],{...baseline.value,content:'乙机改动'});
    b.receive([changeA,changeB]);
    assert.equal(b.inspect(nodeId).heads.length,2);
    assert.deepEqual(b.listConflicts().map(item=>item.nodeId),[nodeId]);
    assert.throws(()=>b.discard(nodeId),/已经变化/);
    const outcome=b.discard(nodeId,[changeA.id,changeB.id]);
    assert.equal(outcome.status,'applied');
    assert.equal(second.getNode(nodeId),null);
    assert.ok(second.trashGet(nodeId),'删除的卡片留在垃圾桶');
    assert.deepEqual(b.listConflicts(),[]);
    const heads=b.inspect(nodeId).heads;
    assert.equal(heads.length,1);
    assert.equal(heads[0].value,null);
    assert.deepEqual(heads[0].parents,[changeA.id,changeB.id].sort());
  }finally{first.close();second.close();}
});

test('同毫秒位置分叉遇到新墓碑和本机保存，旧选择与删除均拒绝',()=>{
  const {first,second}=twoLibraries('content-stale-');
  try{
    const j=new ContentJournal(first);
    const base=j.captureDirty().find(v=>v.nodeId===nodeId);
    const move=position=>makeContentVersion(nodeId,[base.id],{...base.value,position},100);
    const left=move(40),right=move(60);
    j.receive([left,right]);
    const pair=[left.id,right.id].sort();
    assert.deepEqual(j.apply(nodeId),{status:'conflict',versionIds:pair});
    assert.equal(first.getNode(nodeId).position,base.value.position);
    const deleted=makeContentVersion(nodeId,[base.id],null,101);
    j.receive([deleted]);
    assert.throws(()=>j.choose(nodeId,pair,left.id),/已经变化/);
    assert.throws(()=>j.discard(nodeId,pair),/已经变化/);
    const triple=[...pair,deleted.id].sort();
    assert.deepEqual(j.apply(nodeId),{status:'conflict',versionIds:triple});
    first.rename(nodeId,'刚刚保存');
    assert.throws(()=>j.choose(nodeId,triple,deleted.id),/已经变化/);
    const [item]=j.listConflicts();
    assert.equal(item.versions.length,4);
    assert.ok(item.versions.some(v=>v.value?.title==='刚刚保存'));
    assert.throws(()=>j.discard(nodeId,triple),/已经变化/);
    assert.equal(first.getNode(nodeId).title,'刚刚保存');
    j.choose(nodeId,item.versions.map(v=>v.id),right.id);
    assert.equal(j.apply(nodeId).status,'applied');
    assert.equal(first.getNode(nodeId).position,60);
    assert.deepEqual(j.listConflicts(),[]);
  }finally{first.close();second.close();}
});

test('同父独立删除按内容去重，不同父的删除合为保留双方父链的墓碑',()=>{
  const {first,second}=twoLibraries('content-two-deletes-');
  try{
    const j=new ContentJournal(first);
    const base=j.captureDirty().find(v=>v.nodeId===nodeId);
    const a=makeContentVersion(nodeId,[base.id],null,100);
    const copy=makeContentVersion(nodeId,[base.id],null,200);
    assert.equal(a.id,copy.id);
    j.receive([a,copy]);
    assert.equal(j.apply(nodeId).status,'applied');
    const edit=makeContentVersion(nodeId,[base.id],{...base.value,answer:'对端'},101);
    const b=makeContentVersion(nodeId,[edit.id],null,201);
    j.receive([b,edit]);
    assert.equal(j.apply(nodeId).status,'applied');
    assert.equal(first.getNode(nodeId),null);
    const {heads}=j.inspect(nodeId);
    assert.equal(heads.length,1);
    assert.equal(heads[0].value,null);
    assert.deepEqual(heads[0].parents,[a.id,b.id].sort());
    assert.deepEqual(j.listConflicts(),[]);
  }finally{first.close();second.close();}
});

test('schema 12 迁移补上同步版本的 created_at',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const folder=mkdtempSync(join(root,'content-migration-'));
  const db=new Repository(folder);
  try{
    db.importData([deck,{...original,id:nodeId}],'content-fixture');
    db.db.exec(`DROP TABLE sync_content_pending;DROP TABLE sync_content_local;DROP TABLE sync_content_dirty;
      DROP TABLE sync_content_deleted_schedule;DROP TABLE sync_content_versions;PRAGMA user_version=11;`);
    assert.equal(db.info().schemaVersion,11);
    db.close();
    const migrated=new Repository(folder);
    try{
      assert.equal(migrated.info().schemaVersion,47);
      const columns=migrated.query('PRAGMA table_info(sync_content_versions)').all().map(row=>String(row.name));
      assert.ok(columns.includes('created_at'));
      const journal=new ContentJournal(migrated);
      const captured=journal.captureDirty().find(version=>version.nodeId===nodeId);
      assert.ok(captured?.createdAt>0);
      const stored=migrated.query('SELECT created_at FROM sync_content_versions WHERE version_id=?').get(captured.id);
      assert.equal(Number(stored.created_at),captured.createdAt);
      assert.deepEqual(journal.captureDirty(),[]);
    }finally{migrated.close();}
  }finally{try{db.close();}catch{}}
});

test('首次全量内容同步：自动补齐未追踪的历史节点，重复全量准备幂等',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const folder=mkdtempSync(join(root,'content-full-sync-'));
  const first=new Repository(join(folder,'first')),second=new Repository(join(folder,'second'));
  try{
    first.importData([deck,{...original,id:nodeId}],'full-sync');
    // 模拟历史库：sync_content_dirty 被清空且没有任何 sync_content_local 记录
    first.db.exec('DELETE FROM sync_content_dirty; DELETE FROM sync_content_local; DELETE FROM sync_content_versions;');
    const a=new ContentJournal(first),b=new ContentJournal(second);
    assert.equal(a.listVersionIds().ids.length,0);
    // 自动补齐未追踪的存活节点
    const queued=a.enqueueUntracked();
    assert.ok(queued>=2);
    while(first.query('SELECT 1 FROM sync_content_dirty LIMIT 1').get())a.captureDirty();
    const ids=a.listVersionIds().ids;
    assert.ok(ids.length>=2);
    // 对端拉取全部版本并应用，卡片完整同步过去
    b.receive(a.readVersions(ids));
    b.applyPending();
    assert.equal(second.getNode(nodeId)?.content,original.content);
    // 再次执行全量准备是幂等的（0 新版本）
    const repeat=a.prepareFullSync();
    assert.equal(repeat.captured,0);
  }finally{first.close();second.close();}
});

test('current and legacy range hashes preserve verification, payload and missing-parent semantics',()=>{
 const anchor={quote:'原题',prefix:'',suffix:'',start:0,section:'question',highlight:'extract'};
 const old=makeContentVersion(nodeId,[],{...original,anchor},100);
 const ranges={...anchor,ranges:[{start:0,end:1},{start:2,end:3}],stamp:'history'};
 const legacy={...old,value:{...old.value,anchor:ranges}};
 const current=makeContentVersion(nodeId,[],{...original,anchor:ranges},200);
 assert.notEqual(current.id,legacy.id);
 for(const version of [legacy,current]){
  const result=inspectContentVersions(nodeId,[version]);
  assert.deepEqual(result.missing,[]);
  assert.deepEqual(result.heads,[version]);
  assert.throws(()=>inspectContentVersions(nodeId,[{...version,value:{...version.value,title:'tampered'}}]),/校验值/);
  assert.throws(()=>inspectContentVersions('other',[version]),/校验值/);
 }
 const child=makeContentVersion(nodeId,[legacy.id],{...original,content:'next'});
 assert.deepEqual(inspectContentVersions(nodeId,[child]).missing,[legacy.id]);
 assert.deepEqual(inspectContentVersions(nodeId,[legacy,child]).heads,[child]);
});

// 拓扑与正文分离：单卡 300 版 4 KB 正文时，旧实现每次 inspect 都要读全部正文并逐条 SHA-256。
function buildHistory(db,journal,count){
  const insert=db.query('INSERT INTO sync_content_versions(version_id,node_id,parents,value,created_at) VALUES(?,?,?,?,?)');
  const body='x'.repeat(4096);
  let parent=null,last=null;
  for(let index=0;index<count;index++){
    const version=makeContentVersion(nodeId,parent?[parent]:[],{...original,title:'条目'+index,content:body});
    insert.run(version.id,nodeId,JSON.stringify(version.parents),JSON.stringify(version.value),index);
    parent=version.id;last=version;
  }
  return last;
}

test('拓扑与正文分离：300 版历史只读 heads 正文，且比全量读快 3 倍以上',()=>{
  const folder=mkdtempSync(join(os.tmpdir(),'content-graph-'));
  const db=new Repository(join(folder,'library'));
  try{
    db.importData([deck,{...original,id:nodeId}],'graph-fixture');
    const journal=new ContentJournal(db);
    const head=buildHistory(db,journal,300);

    const inspect=journal.inspect(nodeId);
    assert.deepEqual(inspect.missing,[]);
    assert.deepEqual(inspect.heads.map(version=>version.id),[head.id]);

    // 旧路径：整表读出来再逐条校验
    const readAll=()=>{
      const rows=db.query('SELECT * FROM sync_content_versions WHERE node_id=?').all(nodeId)
        .map(row=>({id:String(row.version_id),nodeId:String(row.node_id),parents:JSON.parse(String(row.parents)),
          value:JSON.parse(String(row.value)),createdAt:Number(row.created_at)}));
      return inspectContentVersions(nodeId,rows);
    };
    assert.deepEqual(readAll().heads.map(version=>version.id),[head.id],'两条路径结果必须一致');

    const time=(run)=>{const started=process.hrtime.bigint();for(let index=0;index<20;index++)run();return Number(process.hrtime.bigint()-started)/1e6;};
    time(()=>readAll());
    const slow=time(()=>readAll()),fast=time(()=>journal.inspect(nodeId));
    assert.ok(fast*3<slow,`拓扑读取 ${fast.toFixed(1)} ms，全量读 ${slow.toFixed(1)} ms，没到 3 倍`);
  }finally{db.close();}
});

test('只读 heads 正文：篡改 head 仍报「卡片版本与校验值不一致」',()=>{
  const folder=mkdtempSync(join(os.tmpdir(),'content-graph-tamper-'));
  const db=new Repository(join(folder,'library'));
  try{
    db.importData([deck,{...original,id:nodeId}],'graph-fixture');
    const journal=new ContentJournal(db);
    const head=buildHistory(db,journal,3);
    assert.deepEqual(journal.inspect(nodeId).heads.map(version=>version.id),[head.id]);
    // 篡改 head 的正文：校验值对不上，必须照常抛错（拓扑读取不跳过校验）
    db.query('UPDATE sync_content_versions SET value=? WHERE version_id=?')
      .run(JSON.stringify({...original,title:'被改过',content:'y'.repeat(4096)}),head.id);
    assert.throws(()=>journal.inspect(nodeId),/卡片版本与校验值不一致/);
  }finally{db.close();}
});

test('只读 heads 正文：删掉中间一版后父链缺失进 missing，剩下两段各成 head',()=>{
  const folder=mkdtempSync(join(os.tmpdir(),'content-graph-missing-'));
  const db=new Repository(join(folder,'library'));
  try{
    db.importData([deck,{...original,id:nodeId}],'graph-fixture');
    const journal=new ContentJournal(db);
    buildHistory(db,journal,3);
    const rows=db.query('SELECT version_id FROM sync_content_versions WHERE node_id=? ORDER BY created_at').all(nodeId);
    const middle=String(rows[1].version_id);
    db.query('DELETE FROM sync_content_versions WHERE version_id=?').run(middle);
    const inspected=journal.inspect(nodeId);
    assert.deepEqual(inspected.missing,[middle],'缺父版本应进 missing');
    assert.deepEqual(inspected.heads.map(version=>version.id),[String(rows[0].version_id),String(rows[2].version_id)].sort());
  }finally{db.close();}
});

test('applyPending 自动解开 parent_id 与 source_id 跨卡互等环（B.source=A, C.parent=B, A.parent=C）',()=>{
  const firstDir=mkdtempSync(join(os.tmpdir(),'content-cycle-a-'));
  const secondDir=mkdtempSync(join(os.tmpdir(),'content-cycle-b-'));
  const first=new Repository(join(firstDir,'library'));
  const second=new Repository(join(secondDir,'library'));
  try{
    const folderId='folder:cycle';
    const cardA='card-cycle-a',cardB='card-cycle-b',cardC='card-cycle-c',cardD='card-cycle-d';
    const base=(overrides)=>({kind:'topic',parentId:folderId,sourceId:null,title:'卡',content:'正文',answer:'',anchor:null,position:1,priority:null,...overrides});
    const versions=[
      makeContentVersion(folderId,[],{kind:'folder',parentId:null,sourceId:null,title:'目录',content:'',answer:'',anchor:null,position:1,priority:null},10),
      makeContentVersion(cardB,[],base({title:'相的定义',parentId:folderId,sourceId:cardA,position:1}),11),
      makeContentVersion(cardC,[],base({title:'临界点的定义',parentId:cardB,sourceId:null,position:1}),12),
      makeContentVersion(cardA,[],base({title:'临界温度的定义',parentId:cardC,sourceId:null,position:1}),13),
      makeContentVersion(cardD,[],base({kind:'cloze',title:'子卡',parentId:cardA,content:'[...]测试',answer:'答',position:1}),14),
    ];
    const journal=new ContentJournal(second);
    journal.receive(versions);
    const outcomes=new Map(journal.applyPending().map(({nodeId,result})=>[nodeId,result]));
    for(const id of [folderId,cardA,cardB,cardC,cardD]){
      assert.equal(outcomes.get(id)?.status,'applied',`${id} 应一次性写回成功`);
      assert.ok(second.getNode(id),`${id} 应已落库`);
    }
    assert.equal(second.getNode(cardB)?.sourceId,cardA);
    assert.equal(second.getNode(cardA)?.parentId,cardC);
    assert.equal(second.query('SELECT count(*) AS c FROM sync_content_pending').get().c,0);
  }finally{first.close();second.close();}
});

test('对端只是探测过版本号不算已发布：之后收到的并发改动必须报冲突',()=>{
  const {first,second}=twoLibraries('content-probe-not-published-');
  try{
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();
    // 对端探测 /sync/content/ids 会让本机把改动落成版本，但内容并没有发出去。
    first.save({id:nodeId,revision:first.getNode(nodeId).revision,content:'甲机改动',answer:'原答案'});
    const [changeA]=a.captureDirty();
    assert.equal(first.query('SELECT applied_version_id FROM sync_content_local WHERE node_id=?').get(nodeId).applied_version_id,null,
      '落成版本不等于已发布');
    second.rename(nodeId,'乙机改动');
    const [changeB]=b.captureDirty();
    a.receive([changeB]);
    assert.deepEqual(a.apply(nodeId),{status:'conflict',versionIds:[changeA.id,changeB.id].sort()});
  }finally{first.close();second.close();}
});

test('第三台设备的回执覆盖到版本之后，另一台设备的并行改动仍须选择',()=>{
  const {first,second}=twoLibraries('content-ack-published-');
  try{
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();
    first.save({id:nodeId,revision:first.getNode(nodeId).revision,content:'甲机改动',answer:'原答案'});
    const [changeA]=a.captureDirty();
    const highest=Number(first.query('SELECT max(seq) AS seq FROM sync_content_versions').get().seq);
    assert.equal(a.acknowledge('third',a.indexId(),highest),true);
    assert.equal(first.query('SELECT applied_version_id FROM sync_content_local WHERE node_id=?').get(nodeId).applied_version_id,changeA.id,
      '回执覆盖到该序号才算发布完成');
    second.rename(nodeId,'乙机改动');
    const [changeB]=b.captureDirty();
    a.receive([changeB]);
    const heads=[changeA.id,changeB.id].sort();
    assert.deepEqual(a.apply(nodeId),{status:'conflict',versionIds:heads});
    assert.equal(first.getNode(nodeId).content,'甲机改动');
    // 兼容旧端已生成的合并头，保留原有哈希。
    const legacy=mergeContentVersions(nodeId,[changeA,changeB]);
    a.receive([legacy]);
    assert.deepEqual(a.apply(nodeId),{status:'applied',versionId:legacy.id});
  }finally{first.close();second.close();}
});

test('来源卡在同批同步前已删除（仅剩墓碑）时，摘录卡与子卡应置空 sourceId 正常落库',()=>{
  const {first,second}=twoLibraries('content-dead-source-tombstone-');
  try{
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();
    const source=first.create({kind:'topic',parentId:deck.id,title:'临时来源'}).node;
    const saved=first.save({id:source.id,revision:source.revision,content:'要摘录的正文',answer:''});
    const extract=first.create({kind:'material',parentId:source.id,from:0,to:4,revision:saved.revision}).node;
    first.move(extract.id,deck.id);
    const extractSaved=first.save({id:extract.id,revision:first.getNode(extract.id).revision,content:'摘录正文',answer:''});
    const child=first.create({kind:'cloze',parentId:extract.id,from:0,to:2,revision:extractSaved.revision}).node;
    first.remove(source.id,'branch');
    const versions=a.captureDirty();
    assert.equal(versions.find(version=>version.nodeId===source.id)?.value,null);
    assert.equal(versions.find(version=>version.nodeId===extract.id)?.value?.sourceId,source.id);

    b.receive(versions);
    const outcomes=new Map(b.applyPending().map(({nodeId:id,result})=>[id,result]));
    assert.equal(outcomes.get(source.id)?.status,'applied');
    assert.equal(outcomes.get(extract.id)?.status,'applied');
    assert.equal(outcomes.get(child.id)?.status,'applied');
    assert.equal(second.getNode(source.id),null);
    assert.equal(second.getNode(extract.id)?.sourceId,null);
    assert.equal(second.getNode(child.id)?.parentId,extract.id);
    assert.equal(second.query('SELECT count(*) AS c FROM sync_content_pending').get().c,0);
    assert.deepEqual(second.query('PRAGMA foreign_key_check').all(),[]);
    assert.deepEqual(b.applyPending(),[]);
    assert.deepEqual(b.captureDirty(),[]);
  }finally{first.close();second.close();}
});

test('来源卡已在本地彻底清除（含无版本历史与待恢复分叉）时的 sourceId 处理',()=>{
  const {first,second}=twoLibraries('content-dead-source-purged-');
  try{
    const a=new ContentJournal(first),b=new ContentJournal(second);
    const src=first.create({kind:'topic',parentId:deck.id,title:'来源'}).node;
    const saved=first.save({id:src.id,revision:src.revision,content:'来源正文',answer:''});
    const extract=first.create({kind:'material',parentId:src.id,from:0,to:2,revision:saved.revision}).node;
    first.move(extract.id,deck.id);
    const all=a.captureDirty();
    const srcVer=all.find(version=>version.nodeId===src.id);
    const extractVer=all.find(version=>version.nodeId===extract.id);

    // 1. 本地先把来源卡彻底清除且历史版本已被 GC：摘录卡应直接置空 sourceId 落库。
    b.receive([srcVer]);
    b.applyPending();
    second.remove(src.id,'branch');
    second.trashPurge(src.id);
    second.query('DELETE FROM sync_content_dirty WHERE node_id=?').run(src.id);
    second.query('DELETE FROM sync_content_local WHERE node_id=?').run(src.id);
    second.query('DELETE FROM sync_content_versions WHERE node_id=?').run(src.id);
    b.receive([extractVer]);
    const purgedOutcome=new Map(b.applyPending().map(({nodeId:id,result})=>[id,result]));
    assert.equal(purgedOutcome.get(extract.id)?.status,'applied');
    assert.equal(second.getNode(extract.id)?.sourceId,null);
    assert.deepEqual(second.query('PRAGMA foreign_key_check').all(),[]);

    // 2. 若来源卡已被本地彻底清除，但对端又送来待恢复的非空版本（restore 冲突），摘录卡仍先等待；选择 keep-deleted 后才放行。
    const src2=first.create({kind:'topic',parentId:deck.id,title:'来源二'}).node;
    const saved2=first.save({id:src2.id,revision:src2.revision,content:'来源二正文',answer:''});
    const [src2Ver]=a.captureDirty();
    b.receive([src2Ver]);
    b.applyPending();
    second.remove(src2.id,'branch');
    const src2Tombstone=b.captureDirty().find(version=>version.nodeId===src2.id);
    second.trashPurge(src2.id);
    const extract2=first.create({kind:'material',parentId:src2.id,from:0,to:2,revision:saved2.revision}).node;
    first.move(extract2.id,deck.id);
    const extract2Ver=a.captureDirty().find(version=>version.nodeId===extract2.id);
    const src2Edited=makeContentVersion(src2.id,[src2Tombstone.id],{...src2Ver.value,title:'改过的来源二'});
    b.receive([src2Edited,extract2Ver]);
    const waiting=new Map(b.applyPending().map(({nodeId:id,result})=>[id,result]));
    assert.deepEqual(waiting.get(src2.id),{status:'pending',reason:'restore'});
    assert.deepEqual(waiting.get(extract2.id),{status:'pending',reason:'source',ids:[src2.id]});
    b.resolveStructure({nodeId:src2.id,headId:src2Edited.id,childIds:[],choice:'keep-deleted'});
    const unblocked=new Map(b.applyPending().map(({nodeId:id,result})=>[id,result]));
    assert.equal(unblocked.get(extract2.id)?.status,'applied');
    assert.equal(second.getNode(extract2.id)?.sourceId,null);
    assert.equal(second.query('SELECT count(*) AS c FROM sync_content_pending').get().c,0);
  }finally{first.close();second.close();}
});


test('不同编辑路径得到相同完整内容时收敛，重传不复活旧冲突，离线后继仍保留',()=>{
  const {first,second}=twoLibraries('content-same-result-');
  try{
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();
    first.rename(nodeId,'共同结果');
    const [left]=a.captureDirty();
    second.rename(nodeId,'中间状态');
    const [middle]=b.captureDirty();
    second.rename(nodeId,'共同结果');
    const [right]=b.captureDirty();
    assert.notEqual(left.id,right.id);
    a.receive([right,middle]);b.receive([left]);
    assert.equal(a.apply(nodeId).status,'applied');
    assert.equal(b.apply(nodeId).status,'applied');
    const [joined]=a.inspect(nodeId).heads;
    assert.deepEqual(joined.parents,[left.id,right.id].sort());
    assert.equal(b.inspect(nodeId).heads[0].id,joined.id);
    a.receive([left,right]);assert.deepEqual(a.listConflicts(),[]);
    const later=makeContentVersion(nodeId,[right.id],{...right.value,answer:'离线新答案'});
    a.receive([later]);
    assert.deepEqual(a.apply(nodeId),{status:'conflict',versionIds:[joined.id,later.id].sort()});
    assert.throws(()=>a.choose(nodeId,[left.id,right.id],left.id),/版本已经变化/);
  }finally{first.close();second.close();}
});


test('删除裁决实际生效才归档该卡已知排程冲突，其他卡和后到记录不受影响',()=>{
  const {first,second}=twoLibraries('content-deletion-conflicts-');
  try{
    const j=new ContentJournal(first);
    const base=j.captureDirty().find(v=>v.nodeId===nodeId);
    const removal=makeContentVersion(nodeId,[base.id],null);
    first.rename(nodeId,'本机修改');
    const [edit]=j.captureDirty();
    j.receive([removal]);
    const record=(file,id)=>first.setSetting(`syncConflictRecord:${file}`,{file,detail:{nodeId:id},archived:false});
    const read=file=>first.getSetting(`syncConflictRecord:${file}`);
    record('known',nodeId);record('other','other-card');
    const decision=j.choose(nodeId,[edit.id,removal.id],removal.id);
    assert.equal(read('known').archived,false);
    assert.equal(j.apply(nodeId,false,decision.id).status,'applied');
    assert.equal(first.getNode(nodeId),null);
    assert.equal(read('known').reason,'content-deletion');
    assert.equal(read('known').archived,true);
    assert.equal(read('other').archived,false);
    record('late',nodeId);
    j.receive([decision]);j.applyPending();
    assert.equal(read('late').archived,false);
  }finally{first.close();second.close();}
});
