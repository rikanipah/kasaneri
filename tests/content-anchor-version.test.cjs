// 同步内容版本要把锚点的 ranges / stamp 一起带过去：跨端才画得出多段高亮。
const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {Repository,ContentJournal,makeContentVersion,inspectContentVersions}=require('../dist/storage-test.cjs');

const value=(anchor)=>({kind:'material',parentId:'10',sourceId:'10',title:'子卡',content:'甲乙',answer:'',
  anchor,position:1,priority:null});

test('版本载荷带上锚点的多段区间与指纹',()=>{
  const anchor={quote:'甲乙',prefix:'',suffix:'',start:0,ranges:[{start:0,end:1},{start:1,end:2}],stamp:'2:abc',highlight:'extract'};
  const version=makeContentVersion('20',[],value(anchor));
  assert.deepEqual(version.value.anchor.ranges,[{start:0,end:1},{start:1,end:2}]);
  assert.equal(version.value.anchor.stamp,'2:abc');
});

test('只改区间也换版本号：多段拆分必须同步过去（能力位 contentAnchorRanges）',()=>{
  const single={quote:'甲乙',prefix:'',suffix:'',start:0,ranges:[{start:0,end:2}],stamp:'2:abc'};
  const split={quote:'甲乙',prefix:'',suffix:'',start:0,ranges:[{start:0,end:1},{start:1,end:2}],stamp:'2:abc'};
  assert.notEqual(makeContentVersion('20',[],value(single)).id,makeContentVersion('20',[],value(split)).id);
});

test('老算法编号仍然接受：库里的历史版本不必迁移',()=>{
  const anchor={quote:'甲乙',prefix:'',suffix:'',start:0,ranges:[{start:0,end:1},{start:1,end:2}],stamp:'2:abc'};
  // 老算法把 ranges 整个排除在哈希外：等价于「没有 ranges 字段」算出来的编号。
  const legacyId=makeContentVersion('20',[],value({...anchor,ranges:undefined})).id;
  const legacy={id:legacyId,nodeId:'20',parents:[],value:value(anchor)};
  assert.doesNotThrow(()=>inspectContentVersions('20',[legacy]));
  assert.deepEqual(inspectContentVersions('20',[legacy]).heads.map(version=>version.id),[legacyId]);
});

test('跨端写回时多段锚点原样落下',()=>{
  const db=new Repository(mkdtempSync(join(os.tmpdir(),'content-anchor-')));
  try{
    const folder=db.create({kind:'folder',title:'资料'}).node;
    const parent=db.create({kind:'topic',parentId:folder.id,content:'甲乙'}).node;
    const child=db.create({kind:'material',parentId:parent.id,from:0,to:2,revision:parent.revision}).node;
    const current=db.getNode(child.id);
    assert.equal(db.getNode(child.id).anchor.ranges.length,1);

    db.writeSyncedNode({...current,
      anchor:{...current.anchor,ranges:[{start:0,end:1},{start:1,end:2}]}},current);

    assert.deepEqual(db.getNode(child.id).anchor.ranges,[{start:0,end:1},{start:1,end:2}]);
  }finally{db.close();}
});

test('跨端同步：子卡锚点拆成多段后随版本一起过去',()=>{
  const root=mkdtempSync(join(os.tmpdir(),'content-anchor-sync-'));
  const first=new Repository(join(root,'a')),second=new Repository(join(root,'b'));
  const deck={id:'10',parentId:null,sourceId:null,kind:'folder',title:'牌组',content:'',answer:'',anchor:null,position:1,priority:null};
  const parent={id:'11',parentId:'10',sourceId:null,kind:'topic',title:'父卡',content:'甲乙',answer:'',anchor:null,position:1,priority:null};
  const single={quote:'甲乙',prefix:'',suffix:'',start:0,ranges:[{start:0,end:2}],stamp:'2:abc',highlight:'extract'};
  const child={id:'20',parentId:'11',sourceId:'11',kind:'material',title:'子卡',content:'甲乙',answer:'',anchor:single,position:1,priority:null};
  try{
    for(const db of [first,second])db.importData([deck,parent,child],'anchor-fixture');
    const a=new ContentJournal(first),b=new ContentJournal(second);
    a.captureDirty();b.captureDirty();

    // 本机把一条锚点拆成两段，同时改个标题让这张卡产生版本
    first.query("UPDATE nodes SET anchor=? WHERE id='20'").run(JSON.stringify({...single,ranges:[{start:0,end:1},{start:1,end:2}]}));
    first.rename('20','子卡改名');
    const [change]=a.captureDirty();
    const page=a.listVersionIds(null,10);
    b.receive(a.readVersions(b.missingVersionIds(page.ids)));
    assert.equal(b.applyPending()[0].result.status,'applied');

    assert.equal(second.getNode('20').title,'子卡改名');
    assert.deepEqual(second.getNode('20').anchor.ranges,[{start:0,end:1},{start:1,end:2}],'多段区间跟着版本过去');
    assert.equal(change.nodeId,'20');
  }finally{first.close();second.close();}
});
