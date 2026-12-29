const {test} = require('node:test');
const assert = require('node:assert/strict');
const {join} = require('node:path');
const {tmpdir} = require('node:os');
const {mkdtempSync, rmSync, readdirSync} = require('node:fs');
const {createHash} = require('node:crypto');
const {openLibraryV48, StudyService, ContentJournal} = require('../dist/storage-test.cjs');

test('共享整枝删除提交失败回滚队列、正文和版本，不写回收站文件', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-delete-branch-'));
  const db = (await openLibraryV48(join(root, 'lib'), join(root, 'backup'), Date.now())).repository;
  t.after(() => { db.close(); rmSync(root, {recursive:true, force:true}); });
  const study = await StudyService.create(db);
  const folder = db.create({kind:'folder', title:'目录'}).node.id;
  const card = db.create({kind:'topic', title:'卡片', content:'原文', parentId:folder}).node.id;
  study.register(card);
  const journal = new ContentJournal(db);
  journal.captureDirty();
  const historyDigest = createHash('sha256').update('[]').digest('hex');
  const items = [folder,card].map(id => ({id, version:journal.inspect(id).heads[0].id, historyDigest}));
  const guard = journal.branchGuard(items, []);
  const queue = () => db.query('SELECT * FROM reading_state WHERE node_id=?').get(card);
  const before = queue();
  assert.ok(before);
  const files = readdirSync(db.trashDir);
  assert.throws(() => db.trashDeleteBranch(folder, {
    verify:guard.verify,
    publish(ids) {
      guard.publish(ids);
      assert.ok(db.trashGet(card));
      throw Error('synthetic failure');
    },
  }), /synthetic failure/);
  assert.deepEqual(readdirSync(db.trashDir), files);
  assert.deepEqual(queue(), before);
  assert.equal(db.getNode(card).content, '原文');
  for (const {id,version} of items) {
    assert.ok(!db.trashGet(id));
    assert.deepEqual(journal.inspect(id).heads.map(v=>v.id), [version]);
  }
  assert.throws(() => db.trashDeleteBranch('folder:unfiled',guard));
  const receipt = db.trashDeleteBranch(folder,guard);
  assert.equal(receipt.count,2);
  assert.equal(readdirSync(db.trashDir).length, files.length + 2);
  assert.deepEqual(db.trashDeleteBranch(folder, guard), receipt);
  assert.equal(readdirSync(db.trashDir).length, files.length + 2);
});
test('跨枝批量拒绝重叠、部分已删，末尾失败不遗留文件或版本', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-multi-'));
  const db = (await openLibraryV48(join(root,'lib'),join(root,'backup'),Date.now())).repository;
  t.after(()=>{ db.close(); rmSync(root,{recursive:true,force:true}); });
  const study = await StudyService.create(db);
  const folder = db.create({kind:'folder',title:'目录'}).node.id;
  function topic(title,parentId=folder) {
    const id = db.create({kind:'topic',title,parentId}).node.id;
    study.register(id);
    return id;
  }
  const a=topic('父'), b=topic('子',a), c=topic('另一枝'), d=topic('未选');
  const journal=new ContentJournal(db);
  journal.captureDirty();
  const historyDigest=createHash('sha256').update('[]').digest('hex');
  const items=[a,b,c].map(id=>({id,version:journal.inspect(id).heads[0].id,historyDigest}));
  const guard=journal.branchGuard(items,[]);
  const files=readdirSync(db.trashDir);
  for(const roots of [[a,b,c],[a,a,c],[a],[a,d],[]])
    assert.throws(()=>db.trashDeleteBranch(roots,guard));
  assert.throws(()=>db.trashDeleteBranch([a,c],{verify:guard.verify,publish(ids){
    guard.publish(ids);
    assert.ok(db.trashGet(c) && db.trashGet(b));
    throw Error('rollback');
  }}),/rollback/);
  assert.deepEqual(readdirSync(db.trashDir),files);
  for(const {id,version} of items) {
    assert.ok(db.getNode(id));
    assert.equal(journal.inspect(id).heads[0].id,version);
  }
  const receipt=db.trashDeleteBranch([a,c],guard);
  assert.deepEqual(receipt.branches.map(row=>row.count),[2,1]);
  assert.deepEqual(db.trashDeleteBranch([a,c],guard),receipt);
  assert.ok(db.getNode(d));
  assert.throws(()=>db.trashDeleteBranch([a,d],guard));
  assert.ok(db.getNode(d));
});
