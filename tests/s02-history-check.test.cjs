const { test } = require('node:test'),
  assert = require('node:assert/strict');
const { mkdtempSync, rmSync, readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path'),
  { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const {
  openLibraryV48,
  CardRelations,
  CardDependencies,
  collectSyncOps,
  collectSyncIds,
  applySyncOps,
  maxSyncOpSeq,
  syncOpIndexId,
  writeSyncOpCursor,
  collectMemoryGarbage,
} = require('../dist/storage-test.cjs');
const { check } = require('../scripts/check-sync-history.cjs');
function digests(dir) {
  const hash = createHash('sha256');
  for (const key of readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name))
    .sort()) {
    hash.update(key);
    hash.update(readFileSync(key));
  }
  return hash.digest('hex');
}
test('仅检测越过游标且无回执的原事件，检查前后两库逐文件一致', async t => {
  const root = mkdtempSync(join(tmpdir(), 'read-only-history-')),
    left = join(root, 'A'),
    right = join(root, 'B');
  const clock = Date.now;
  let now = clock() - 60000;
  Date.now = () => now;
  t.after(() => {
    Date.now = clock;
  });
  let a, b;
  t.after(() => {
    a?.close();
    b?.close();
    rmSync(root, { recursive: true, force: true });
  });
  a = (await openLibraryV48(left, join(root, 'bakA'), Date.now())).repository;
  b = (await openLibraryV48(right, join(root, 'bakB'), Date.now())).repository;
  const idx = syncOpIndexId(a);
  const folder = a.create({ kind: 'folder', title: '夹' }).node;
  b.writeSyncedNode(folder, null);
  const make = (name, target = true) => {
    const n = a.create({ kind: 'cloze', title: name, parentId: folder.id, content: '题', answer: '答' }).node;
    if (target) b.writeSyncedNode(n, null);
    return n.id;
  };
  const x = make('甲'),
    y = make('乙'),
    live = make('正常'),
    deleted = make('删'),
    late = make('待补', false),
    lost = make('端点缺', false);
  const old = make('后写胜'),
    gc = make('旧'),
    after = make('游标后');
  const rel = new CardRelations(a),
    dep = new CardDependencies(a);
  const ops = () => collectSyncOps(a, collectSyncIds(a, true)).filter(op => op.kind === 'memory');
  const add = id => {
    rel.addRelated(x, id, 'child');
    return ops().find(op => Object.values(JSON.parse(op.afterState)).includes(id));
  };
  const missing = add(y);
  dep.setOverride(x, y, 'require', null);
  const required = ops().find(op => op.action === 'prerequisite');
  assert.equal(applySyncOps(b, [add(live)]).applied, 1);
  b.remove(deleted, 'branch');
  b.trashPurge(deleted);
  assert.equal(applySyncOps(b, [add(deleted)]).skipped, 1);
  assert.equal(applySyncOps(b, [add(late)]).deferred, 1);
  add(lost);
  dep.setOverride(x, old, 'require', null);
  dep.setOverride(x, gc, 'require', null);
  dep.setOverride(x, gc, 'ignore', 'require');
  assert.equal(collectMemoryGarbage(a, Date.now() + 3600000, 0), 1);
  const ignored = ops().filter(op => JSON.parse(op.afterState).b === gc);
  assert.equal(applySyncOps(b, ignored).applied, 1);
  now += 1000;
  new CardDependencies(b).setOverride(x, old, 'require', null);
  new CardDependencies(b).setOverride(x, old, 'ignore', 'require');
  const cursor = maxSyncOpSeq(a);
  // 模拟旧版本收到了流式页并推进水位，但有部分合法关系没有写入。
  writeSyncOpCursor(b, 'sender', idx, cursor);
  add(after);
  writeSyncOpCursor(b, 'ahead', idx, cursor + 99);
  a.close();
  a = null;
  b.close();
  b = null;
  const before = digests(root);
  const report = check(left, right, 'sender', 100);

  assert.deepEqual(
    report.sample.map(r => r.id),
    [missing.id, required.id],
  );
  assert.deepEqual(report.stats, {
    candidate: 2,
    received: 2,
    receipt: 1,
    pending: 1,
    blocked: 1,
    superseded: 1,
    'no-original': 1,
  });
  assert.equal(report.cursor, cursor);
  assert.equal(check(left, right, 'different').status, 'unknown-cursor');
  assert.equal(check(right, left, 'sender').status, 'unknown-cursor');
  assert.deepEqual(check(left, right, 'sender', 100), report);
  const argv = ['--from', left, '--to', right, '--sender', 'sender'];
  const result = cli(...argv);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'ok', cursor, stats: report.stats });
  const sample = JSON.parse(cli(...argv, '--sample', '1').stdout);
  assert.equal(sample.truncated, true);
  assert.deepEqual(sample.sample, [report.sample[0]]);
  const list = cli('--list', ...argv);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout), {
    status: 'ok', cursor, stats: report.stats,
    candidates: report.sample.map(({seq, id}) => ({seq, id})),
  });
  const unknown = cli(...argv.slice(0, -1), 'other', '--list');
  assert.equal(unknown.status, 2);
  assert.deepEqual(JSON.parse(unknown.stdout), {status:'unknown-cursor'});
  assert.equal(cli(...argv.slice(0, -1), 'ahead').status, 2);
  assert.equal(cli(...argv.slice(0, -1), 'other').status, 2);
  assert.throws(() => check(left, left, 'sender'), /不同/);
  assert.equal(digests(root), before);
});

function cli(...args) {
  return require('node:child_process').spawnSync(
    process.execPath,
    [require.resolve('../scripts/check-sync-history.cjs'), ...args],
    { encoding: 'utf8', windowsHide: true },
  );
}
test('命令行仅接受明确核查参数，不提供补回和重置入口', () => {
  assert.equal(cli('--help').status, 0);
  const args = ['--from', 'a', '--to', 'b', '--sender', 'sender'];
  for (const more of [
    ['--write', '1'],
    ['--reset', '1'],
    ['--sender', 'again'],
    ['--sample', '0'],
    ['--sample', '101'],
    ['--list', '--list'],
    ['--list', '--sample', '1'],
    ['--sample', '100', '--list'],
    ['--list', 'output.json'],
    ['--list', '--write', '1'],
  ]) {
    const result = cli(...args, ...more);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /仅限同一配对/);
  }
});
test('只读核查拒绝旁文件、同一数据库硬链接及错误结构，不创建缺少的副本', async t => {
  const fs = require('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'history-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'source'),
    peer = join(root, 'target');
  assert.throws(() => check(dir, peer, 'sender'));
  assert.deepEqual(fs.readdirSync(root), []);
  const a = (await openLibraryV48(dir, join(root, 'bak'), Date.now())).repository;
  try {
    assert.throws(() => check(dir, peer, 'sender'), /旁文件/);
  } finally {
    a.close();
  }
  fs.mkdirSync(peer);
  const file = join(peer, 'library.sqlite');
  fs.linkSync(join(dir, 'library.sqlite'), file);
  assert.throws(() => check(dir, peer, 'sender'), /常规数据库/);
  fs.copyFileSync(join(dir, 'history.sqlite'), join(peer, 'history.sqlite'));
  assert.throws(() => check(dir, peer, 'sender'), /不同/);
  fs.unlinkSync(file);
  const db = new (require('node:sqlite').DatabaseSync)(file);
  try {
    db.exec('PRAGMA user_version=48');
  } finally {
    db.close();
  }
  assert.throws(() => check(dir, peer, 'sender'), /缺少同步记录表/);
});
test('显式完整清单跨越抽样和分块边界，仅输出原编号和流序号，拒绝采信损坏的尾部',async t=>{
  const root = mkdtempSync(join(tmpdir(), 'full-list-'));
  const left=join(root,'left'),right=join(root,'right');
  let a,b;
  t.after(()=>{a?.close();b?.close();rmSync(root,{force:true,recursive:true});});
  a=(await openLibraryV48(left,join(root,'bakA'),Date.now())).repository;
  b=(await openLibraryV48(right,join(root,'bakB'),Date.now())).repository;
  const index=syncOpIndexId(a);
  const folder=a.create({kind:'folder',title:'不要输出文件夹名称'}).node;
  b.writeSyncedNode(folder,null);
  function card(){
    const node=a.create({kind:'cloze',parentId:folder.id,title:'不要输出标题',content:'不要输出正文',answer:'不要输出答案'}).node;
    b.writeSyncedNode(node,null);
    return node.id;
  }
  const x=card(),r=new CardRelations(a),d=new CardDependencies(a);
  writeSyncOpCursor(b,'empty',index,maxSyncOpSeq(a));
  a.transaction(()=>b.transaction(()=>{
    for(let i=0;i<205;i++){
      const y=card();
      if(i%2) d.setOverride(x,y,'require',null);
      else r.addRelated(x,y,'child');
    }
  }));
  const expected=a.query("SELECT seq,event_id id FROM sync_op_stream WHERE kind='memory' ORDER BY seq").all().map(row=>({...row}));
  assert.equal(expected.length,205);
  const cursor=maxSyncOpSeq(a);
  writeSyncOpCursor(b,'sender',index,cursor);
  // 最后一条异常事件只落在第二个核查游标内。任何已经输出的片段均不能拼成可被采信的结果。
  a.query(`INSERT INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
    VALUES(?,'relation',?,?,'on','{"kind":"related"}',?,?)`)
    .run('memory:不要输出异常记录',x,card(),Date.now(),Date.now());
  writeSyncOpCursor(b,'bad',index,maxSyncOpSeq(a));
  a.close();a=null;b.close();b=null;
  const before=digests(root);
  const argv=['--from',left,'--to',right,'--sender'];
  const base=cli(...argv,'sender');
  assert.equal(base.status,0);
  assert.deepEqual(JSON.parse(base.stdout),{status:'ok',cursor,stats:{candidate:205}});
  const limited=JSON.parse(cli(...argv,'sender','--sample','100').stdout);
  assert.equal(limited.sample.length,100);
  assert.equal(limited.truncated,true);
  const full=cli(...argv,'sender','--list');
  assert.equal(full.status,0,full.stderr);
  assert.deepEqual(JSON.parse(full.stdout),{status:'ok',cursor,stats:{candidate:205},candidates:expected});
  assert.equal(cli(...argv,'sender','--list').stdout,full.stdout);
  assert.ok(!full.stdout.includes(x) && !full.stdout.includes('不要输出'));
  const empty=cli(...argv,'empty','--list');
  assert.equal(empty.status,0);
  assert.deepEqual(JSON.parse(empty.stdout).candidates,[]);
  const invalid=cli(...argv,'bad','--list');
  assert.equal(invalid.status,1);
  assert.throws(()=>JSON.parse(invalid.stdout));
  assert.ok(!(invalid.stdout+invalid.stderr).includes('不要输出'));
  assert.equal(digests(root),before);
});
