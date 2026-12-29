const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Worker } = require('node:worker_threads');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const REPO = process.env.T02_REPO_DIR || resolve(__dirname, '..');
const { DatabaseClient, Repository, openLibraryV48, validateSnapshot, writeSnapshot } = require(join(REPO, 'dist', 'storage-test.cjs'));

async function startClient(root, name, expectedSchema) {
  const worker = new Worker(join(REPO, 'dist', 'worker.cjs'), {
    workerData: { expectedSchema, libraryDir: join(root, name), trashDir: join(root, name + '-trash'), locale: 'zh-CN' },
  });
  const connection = new DatabaseClient(worker, () => {});
  await connection.ready;
  return connection;
}

function readState(libDir, nodeId) {
  const db = new Repository(libDir);
  try {
    const row = db.query('SELECT due_at,interval_ms,reps,last_read_at,enabled,revision FROM reading_state WHERE node_id=?').get(nodeId);
    const logs = Number(db.query('SELECT COUNT(*) AS n FROM reading_log WHERE node_id=? AND undone_at IS NULL').get(nodeId).n);
    const pending = db.getSetting('readingPendingGrade:' + nodeId) ?? null;
    const schema = db.info().schemaVersion;
    return { row, logs, pending, schema };
  } finally {
    db.close();
  }
}

test('T02-1: 待办会话中读 B 首次直接制卡，验明会话身份、留在 B、不改排程且不虚增评价', { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-case1-'));
  const libDir = join(root, 'library');
  const client = await startClient(root, 'library');
  try {
    const req = (a, p) => client.request(a, p);
    const folder = (await req('create', { kind: 'folder', parentId: null, title: 'T02-Deck' })).node;
    const cardB = (await req('create', { kind: 'topic', parentId: folder.id, title: 'Card-B', content: 'Alpha Beta Gamma Delta' })).node;

    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    assert.equal(snap.item?.id, cardB.id);
    const { sessionId } = snap;
    const { token } = snap.item;

    // Wrong session credential must be rejected atomically
    await assert.rejects(
      req('create', {
        parentId: cardB.id,
        sourceId: cardB.id,
        kind: 'material',
        from: 0,
        to: 5,
        revision: cardB.revision,
        readingSession: { sessionId, token: 'wrong-token' },
      }),
      /会话|提交|Invalid/,
    );

    const originalDue = (await req("openCard",{id:cardB.id})).flags.dueAt;
    const createdC = await req('create', {
      parentId: cardB.id,
      sourceId: cardB.id,
      kind: 'material',
      from: 0,
      to: 5,
      revision: cardB.revision,
      readingSession: { sessionId, token },
    });

    // Session stays on B with same token, even after refresh!
    assert.ok(createdC.study, 'verified readingSession should return refreshed study snapshot');
    assert.equal(createdC.study.item?.id, cardB.id);
    assert.equal(createdC.study.item?.token, token);

    const refreshed = await req('reviewRefresh', { mode: 'reading' });
    assert.equal(refreshed.item?.id, cardB.id, 'refresh must keep B in hand despite future due_at');
    assert.equal(refreshed.item?.token, token);

    await client.close();
    const st = readState(libDir, cardB.id);
    assert.equal(st.schema, 47);
    assert.equal(st.row.enabled, 1);
    assert.equal(st.row.reps, 0, 'must not fabricate reps');
    assert.equal(st.logs, 0, 'must not fabricate reading_log rows');
    assert.equal(st.pending,null);
    assert.equal(st.row.due_at,originalDue);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-2: 同周期追加制卡 D 不推迟 B 到期日；正式评价后制卡保留评价', { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-case2-'));
  const libDir = join(root, 'library');
  const client = await startClient(root, 'library');
  try {
    const req = (a, p) => client.request(a, p);
    const folder = (await req('create', { kind: 'folder', parentId: null, title: 'T02-Deck2' })).node;
    const cardB = (await req('create', { kind: 'topic', parentId: folder.id, title: 'Card-B2', content: 'First Second Third Fourth' })).node;

    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    const cred = { sessionId: snap.sessionId, token: snap.item.token };

    const c1 = await req('create', { parentId: cardB.id, sourceId: cardB.id, kind: 'material', from: 0, to: 5, revision: cardB.revision, readingSession: cred });
    const revAfterC1 = c1.study.item.revision;

    // Second excerpt D in same cycle must NOT change revision or push due_at
    const c2 = await req('create', { parentId: cardB.id, sourceId: cardB.id, kind: 'cloze', from: 6, to: 12, revision: cardB.revision, readingSession: cred });
    assert.equal(c2.study.item?.id, cardB.id);
    assert.equal(c2.study.item?.revision, revAfterC1, 'second excerpt in same cycle must not re-schedule B');

    // Formal grade on B finishes this cycle
    await req('reviewGrade', {
      sessionId: snap.sessionId,
      token: c2.study.item.token,
      revision: c2.study.item.revision,
      action: 'read',
    });

    await req('create', { parentId: cardB.id, sourceId: cardB.id, kind: 'material', from: 13, to: 18, revision: cardB.revision });

    await client.close();
    const st = readState(libDir, cardB.id);
    assert.equal(st.logs, 1, 'exactly 1 formal reading_log entry');
    assert.equal(st.row.reps, 1);
    assert.equal(st.pending,null);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-3: 已完成卡 B (dismissed) 直接制卡保持完成状态且保留历史与优先度', { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-case3-'));
  const libDir = join(root, 'library');
  const client = await startClient(root, 'library');
  try {
    const req = (a, p) => client.request(a, p);
    const folder = (await req('create', { kind: 'folder', parentId: null, title: 'T02-Deck3' })).node;
    const cardB = (await req('create', { kind: 'topic', parentId: folder.id, title: 'Card-B3', content: 'Dismissed card body text' })).node;
    await req('setPriority', { id: cardB.id, priority: 7 });

    const snap = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    await req('reviewGrade', { sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'dismiss' });

    const openedDismissed = await req('openCard', { id: cardB.id });
    assert.equal(openedDismissed.flags.dismissed, true);
    assert.equal(openedDismissed.flags.pushEnabled, false);

    // Direct excerpt from dismissed card B
    await req('create', { parentId: cardB.id, sourceId: cardB.id, kind: 'material', from: 0, to: 9, revision: cardB.revision });

    const afterCreation = await req('openCard', { id: cardB.id });
    assert.equal(afterCreation.flags.dismissed,true);
    assert.equal(afterCreation.flags.pushEnabled,false);
    assert.equal(afterCreation.flags.dueAt,openedDismissed.flags.dueAt);
    assert.equal(afterCreation.flags.priority, 7, 'manual priority must be preserved');

    await client.close();
    const st = readState(libDir, cardB.id);
    assert.equal(st.logs, 1, 'prior dismiss history preserved');
    assert.equal(st.pending,null);
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-4: undoCreation 原子恢复来源卡原排程与已完成态；主动删除 remove 不回退', { timeout: 15000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-case4-'));
  const libDir = join(root, 'library');
  const client = await startClient(root, 'library');
  try {
    const req = (a, p) => client.request(a, p);
    const folder = (await req('create', { kind: 'folder', parentId: null, title: 'T02-Deck4' })).node;
    const cardDismissed = (await req('create', { kind: 'topic', parentId: folder.id, title: 'Dismissed-Undo', content: 'Undo dismissed card' })).node;
    const cardDelete = (await req('create', { kind: 'topic', parentId: folder.id, title: 'Active-Delete', content: 'Delete child keeps schedule' })).node;

    // Dismiss cardDismissed
    const s = await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    const focused = await req('reviewFocus', { id: cardDismissed.id, mode: 'reading' });
    await req('reviewGrade', { sessionId: focused.sessionId, token: focused.item.token, revision: focused.item.revision, action: 'dismiss' });

    // Excerpt C1 from dismissed card -> reactivates -> undoCreation -> restores dismissed=true, enabled=0
    const c1 = (await req('create', { parentId: cardDismissed.id, sourceId: cardDismissed.id, kind: 'material', from: 0, to: 4, revision: cardDismissed.revision })).node;
    assert.equal((await req('openCard', { id: cardDismissed.id })).flags.dismissed, true);

    await req('undoCreation', { id: c1.id });
    const afterUndo = await req('openCard', { id: cardDismissed.id });
    assert.equal(afterUndo.flags.dismissed, true, 'undoCreation must restore dismissed=true');
    assert.equal(afterUndo.flags.pushEnabled, false, 'undoCreation must restore enabled=0');

    // Excerpt C2 from active cardDelete -> active remove(trash) -> B keeps pending-grade schedule
    const c2 = (await req('create', { parentId: cardDelete.id, sourceId: cardDelete.id, kind: 'material', from: 0, to: 6, revision: cardDelete.revision })).node;
    const dueAfterCreate = (await req('openCard', { id: cardDelete.id })).flags.dueAt;
    await req('remove', { id: c2.id, mode: 'single' });
    const afterRemove = await req('openCard', { id: cardDelete.id });
    assert.equal(afterRemove.flags.dueAt, dueAfterCreate, 'active delete must NOT revert B schedule');
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('T02-5: 冷重启持久化（同周期追加不推迟 + 重启后 undoCreation 仍可恢复已完成态 + Schema 47 快照完整）', { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 't02-case5-'));
  const libDir = join(root, 'library');
  let client = await startClient(root, 'library');
  let cardActive, cardDismissed, childDismissed, dueAfterFirst;
  try {
    const req = (a, p) => client.request(a, p);
    const folder = (await req('create', { kind: 'folder', parentId: null, title: 'T02-Deck5' })).node;
    cardActive = (await req('create', { kind: 'topic', parentId: folder.id, title: 'Persist-Active', content: 'Persist active body text' })).node;
    cardDismissed = (await req('create', { kind: 'topic', parentId: folder.id, title: 'Persist-Dismissed', content: 'Persist dismissed body text' })).node;

    await req('reviewStart', { folderId: folder.id, mode: 'reading' });
    const f = await req('reviewFocus', { id: cardDismissed.id, mode: 'reading' });
    await req('reviewGrade', { sessionId: f.sessionId, token: f.item.token, revision: f.item.revision, action: 'dismiss' });

    const t0 = (await req("openCard",{id:cardActive.id})).flags.dueAt;
    await req('create', { parentId: cardActive.id, sourceId: cardActive.id, kind: 'material', from: 0, to: 7, revision: cardActive.revision });
    dueAfterFirst = (await req('openCard', { id: cardActive.id })).flags.dueAt;
    assert.equal(dueAfterFirst,t0);

    childDismissed = (await req('create', { parentId: cardDismissed.id, sourceId: cardDismissed.id, kind: 'material', from: 0, to: 7, revision: cardDismissed.revision })).node;
    assert.equal((await req('openCard', { id: cardDismissed.id })).flags.dismissed, true, 'dismissed card stays dismissed before restart');
    await client.close();

    // Cold restart worker on same library dir
    client = await startClient(root, 'library');
    const req2 = (a, p) => client.request(a, p);

    // Additional excerpt on cardActive after cold restart must not push due_at
    await req2('create', { parentId: cardActive.id, sourceId: cardActive.id, kind: 'cloze', from: 8, to: 14, revision: cardActive.revision });
    assert.equal((await req2('openCard', { id: cardActive.id })).flags.dueAt, dueAfterFirst);

    // undoCreation after cold restart still restores dismissed state
    await req2('undoCreation', { id: childDismissed.id });
    const restored = await req2('openCard', { id: cardDismissed.id });
    assert.equal(restored.flags.dismissed, true);
    assert.equal(restored.flags.pushEnabled, false);
    await client.close();

    // Verify Schema 47 & snapshot-integrity
    const snapDir = join(root, 'snap');
    const db = new Repository(libDir);
    try {
      assert.equal(db.info().schemaVersion, 47);
      const snapOut = await writeSnapshot(libDir, snapDir);
      await validateSnapshot(snapOut.path || snapOut);
    } finally {
      db.close();
    }
  } finally {
    await client.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('摘录后撤销子卡不改后续留存或完成状态', { timeout: 60000 }, async () => {
  for (const mode of ['hold', 'clear-hold', 'clear-convert-hold', 'clear-dismiss']) {
    const root = mkdtempSync(join(tmpdir(), 'excerpt-conflict-'));
    let client = await startClient(root, 'library');
    const req = (action, payload) => client.request(action, payload);
    try {
      const parentId = (await req('create', { kind: 'folder', parentId: null, title: '来源状态' })).node.id;
      const card = (await req('create', { kind: 'topic', parentId, title: '原卡', content: 'Alpha Beta Gamma' })).node;
      const { id } = card;
      const start = () => req('reviewStart', { folderId: parentId, mode: 'reading' });
      const snap = await start();
      const child = (await req('create', {
        parentId: id, sourceId: id, kind: 'material', from: 0, to: 5, revision: card.revision,
        readingSession: { sessionId: snap.sessionId, token: snap.item.token },
      })).node;
      if (mode.startsWith('clear')) {
        await req('save', { id, revision: (await req('openCard', { id })).note.revision, content: '', answer: '' });
      }
      if (mode.includes('convert')) await req('changeKind', { id, kind: 'cloze' });
      const hold = mode.endsWith('hold');
      if (hold) await req('setCardHold', { id, hold: true });
      else {
        const { sessionId, item } = await req('reviewRefresh', { mode: 'reading' });
        await req('reviewGrade', { sessionId, token: item.token, revision: item.revision, action: 'dismiss' });
      }
      await req('undoCreation', { id: child.id });
      await client.close();
      client = await startClient(root, 'library');
      const { flags } = await req('openCard', { id });
      assert.equal(flags.hold, hold);
      assert.equal(flags.dismissed, !hold);
      assert.equal(flags.pushEnabled, false);
      assert.ok(!(await req('children', { parentId:id })).items.some(c=>c.id===child.id));
      assert.notEqual((await start()).item?.id, id);
      await client.close();
      const state = readState(join(root, 'library'), id);
      assert.equal(state.row.enabled, 0);
      assert.equal(state.logs, hold ? 0 : 1);
      assert.equal(state.pending, null);
    } finally {
      await client.close().catch(() => {});
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
});

test('v48 建立直属子卡不改变已完成来源排程，也不生成来源同步事件',async t=>{
  const root=mkdtempSync(join(tmpdir(),'kn-manual-source-'));
  const dir=join(root,'library');
  const {repository}=await openLibraryV48(dir);
  repository.close();
  const client=await startClient(root,'library',48);
  t.after(async()=>{await client.close();rmSync(root,{recursive:true,force:true})});
  const req=(key,data)=>client.request(key,data);
  const folder=(await req('create',{kind:'folder',parentId:null,title:'test'})).node;
  const {id}= (await req('create',{kind:'topic',parentId:folder.id,title:'source',content:'source'})).node;
  const snap=await req('reviewStart',{folderId:folder.id,mode:'reading'});
  assert.equal(snap.item.id,id);
  await req('reviewGrade',{sessionId:snap.sessionId,token:snap.item.token,revision:snap.item.revision,action:'dismiss'});
  const state=()=>{
    const db=new Repository(dir);
    try {
      return {
        row: db.query('SELECT * FROM reading_state WHERE node_id=?').get(id),
        ops: db.query('SELECT * FROM hist.study_operations WHERE node_id=? ORDER BY rowid').all(id),
        pending: db.getSetting('readingPendingGrade:'+id),
      };
    } finally {db.close()}
  };
  const before=state();
  assert.equal(before.row.enabled,0);
  assert.equal(before.pending,null);
  for(const kind of ['material','cloze']){
    const child=await req('createMemoryChild',{id,kind,title:'child '+kind});
    assert.ok(child.node.id);
    assert.deepEqual(state(),before);
  }
});
