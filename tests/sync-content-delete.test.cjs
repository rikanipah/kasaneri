const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  openLibraryV48, StudyService, ContentJournal, DatabaseClient, makeContentVersion,
  createSyncHttpServer, createSyncRequestVerifier, signedSyncHeaders,
} = require('../dist/storage-test.cjs');

const secret = 'synthetic-delete';
const endpoint = '/sync/content/delete';
const declaration = { version: 'test-135', priorityScale: 'ascending-v1' };

async function fixture(t, { child = false, contentSync = true, registered = true, image = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kn-delete-'));
  const libraryDir = join(root, 'library');
  let client, server, editing = false;
  const errors = [];
  t.after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    if (client) await client.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const open = async () => (await openLibraryV48(libraryDir, join(root, 'backup'), Date.now())).repository;
  const db = await open();
  let id, childId, second, folder, active, folderVersion;
  try {
    const study = await StudyService.create(db);
    folder = db.create({ kind: 'folder', title: '目录—' }).node.id;
    id = db.create({ kind: 'topic', title: '测试叶卡 / 😀', content: image ? '原文 ![[asset:' + 'a'.repeat(64) + ']]' : '原文', parentId: folder }).node.id;
    if (registered) study.register(id);
    const journal = new ContentJournal(db);
    const versions = journal.captureDirty();
    active = versions.find(v => v.nodeId === id);
    folderVersion = versions.find(v => v.nodeId === folder);
    if (child === 2) second = db.create({ kind: 'topic', title: '另一张子卡', parentId: id }).node.id;
    if (child) childId = db.create({ kind: 'topic', title: '保留子卡', parentId: id }).node.id;
  } finally { db.close(); }
  const deletion = makeContentVersion(id, [active.id], null, 1800000000000);
  async function restart() {
    if (client) await client.close();
    client = new DatabaseClient(new Worker(join(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, contentSync, expectedSchema: 48 },
    }), () => {});
    await client.ready;
  }
  await restart();
  const call = (action, payload) => client.request(action, payload);
  server = createSyncHttpServer({
    contentSync, requirePriorityScale: true, passphrase: () => secret,
    verify: createSyncRequestVerifier(':memory:'), waitForDatabase: async () => {},
    getVersion: () => declaration.version, deviceId: 'desktop-135',
    promoteLegacyDecisions: async () => {}, writeConflicts: async () => {}, onError: e => errors.push(e),
    call(action, payload) {
      // 编辑锁只由桌面宿主提供。对端不能在请求中替换名单。
      if (action === 'syncContentDelete') {
        assert.equal(payload.protectedIds, undefined);
        return call(action, { ...payload, protectedIds: editing ? [id] : [] });
      }
      return call(action, payload);
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const post = async (data = {}, path = endpoint, key = secret) => {
    const body = JSON.stringify({ ...declaration, ...data });
    const headers = signedSyncHeaders(key, 'POST', path, body);
    const res = await fetch('http://127.0.0.1:' + server.address().port + path, { method: 'POST', body, headers });
    return res.ok ? res.json() : res.status;
  };
  const send = (more = {}) => post({ deletion, ...more });
  const receipt = (status, headId = null) => ({ nodeId: id, deletionId: deletion.id, status, headId });
  const read = ids => call('syncContentRead', { ids });
  const live = async () => {
    const copy = await open();
    try { return copy.getNode(id); } finally { copy.close(); }
  };
  return { call, post, send, receipt, active, folderVersion, id, childId, second, deletion, live, read, restart, open,
    protect(value) { editing = value; } };
}

test('签名正文通道关闭时不声明删除能力，拒绝写入', async t => {
  const f = await fixture(t, { contentSync: false });
  assert.equal((await f.post({}, '/sync/ping')).contentDelete, undefined);
  assert.equal(await f.send(), 404);
  assert.equal((await f.live()).title, f.active.value.title);
});

test('签名删除拒绝伪造摘要、活内容、多父、缺父、异卡、文件夹和已删父版本', async t => {
  const f = await fixture(t);
  const { deletion: d, active: v, id, folderVersion: folder } = f;
  assert.equal((await f.post({}, '/sync/ping')).contentDelete, 1);
  assert.equal(await f.post({ deletion: d }, endpoint, 'other'), 401);
  assert.equal(await f.send({ restore: 'true' }), 400);
  for (const deletion of [
    [d], v, { ...d, id: 'a'.repeat(64) }, { ...d, parents: [v.id, v.id] }, { ...d, createdAt: -1 },
    { ...d, value: undefined }, { ...d, deleted: true }, makeContentVersion(id, [], null, 1),
  ]) assert.equal(await f.send({ deletion }), 400);
  for (const [node, parent] of [[id, 'a'.repeat(64)], [id, folder.id], [folder.nodeId, folder.id]]) {
    const deletion = makeContentVersion(node, [parent], null, 1);
    assert.deepEqual(await f.send({ deletion }), { nodeId: node, deletionId: deletion.id, status: 'pending', headId: null });
    assert.deepEqual(await f.read([deletion.id]), []);
  }
  assert.deepEqual(await f.send({ restore: true }), f.receipt('pending'));
  assert.deepEqual(await f.read([d.id]), []);
  assert.equal((await f.live()).title, v.value.title);
  assert.deepEqual(await f.send(), f.receipt('applied', d.id));
  const nested = makeContentVersion(id, [d.id], null, 2);
  assert.equal((await f.send({ deletion: nested })).status, 'pending');
  assert.deepEqual(await f.read([nested.id]), []);
});

test('唯一删除头在编辑中不算确认，重开重送仅软删除一次，原文恢复后旧删除不能再次移除原卡', async t => {
  const f = await fixture(t);
  const { deletion: d, active: v, id } = f;
  f.protect(true);
  assert.deepEqual(await f.send({ protectedIds: [] }), f.receipt('pending'));
  assert.deepEqual(await f.read([d.id]), [d]);
  assert.equal((await f.live()).content, '原文');
  f.protect(false);
  assert.deepEqual(await f.send({ restore: true }), f.receipt('pending'));
  assert.equal((await f.live()).content, '原文');
  await f.restart();
  assert.deepEqual(await f.send(), f.receipt('applied', d.id));
  assert.equal(await f.live(), null);
  await f.restart();
  assert.deepEqual(await f.send({ deletion: { ...d, createdAt: d.createdAt + 100 } }), f.receipt('applied', d.id));
  assert.deepEqual(await f.read([d.id]), [d]);
  f.protect(true);
  assert.deepEqual(await f.send({ restore: true }), f.receipt('pending'));
  assert.equal(await f.live(), null);
  f.protect(false);
  const r = makeContentVersion(id, [d.id], v.value);
  assert.deepEqual(await f.send({ restore: true }), f.receipt('applied', r.id));
  const [stored] = await f.read([r.id]);
  assert.deepEqual(stored.value, r.value);
  assert.ok(v.value.todoStart && r.value.todoStart);
  assert.notEqual(r.value.todoStart.checksum, v.value.todoStart.checksum);
  await f.restart();
  assert.deepEqual(await f.send(), f.receipt('applied', r.id));
  assert.deepEqual(await f.send({ restore: true }), f.receipt('applied', r.id));
  assert.equal((await f.live()).content, '原文');
  await f.call('rename', { id, title: '后续编辑' });
  assert.deepEqual(await f.send({ restore: true }), f.receipt('conflict'));
  assert.equal((await f.live()).title, '后续编辑');
});

test('不把待应用的任意新正文当成原卡恢复，也不因旧删除重试自动应用它', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.send(), f.receipt('applied', f.deletion.id));
  const edit = makeContentVersion(f.id, [f.deletion.id], { ...f.active.value, title: '另一个版本' }, 1800000000001);
  await f.call('syncContentReceive', { versions: [edit] });
  assert.deepEqual(await f.send(), f.receipt('conflict'));
  assert.deepEqual(await f.send({ restore: true }), f.receipt('conflict'));
  assert.equal(await f.live(), null);
  assert.deepEqual(await f.read([edit.id]), [edit]);
});

test('相同正文摘要无法代替原卡待办起点，删除重试不应用被改写的恢复', async t => {
  const f = await fixture(t);
  const { deletion: d, active: v, id } = f;
  assert.deepEqual(await f.send(), f.receipt('applied', d.id));
  const original = makeContentVersion(id, [d.id], v.value);
  const altered = makeContentVersion(id, [d.id], {
    ...v.value, todoStart: { ...v.value.todoStart, due: v.value.todoStart.due + 1 },
  }, 1800000000020);
  assert.equal(original.id, altered.id);
  assert.notEqual(original.value.todoStart.checksum, altered.value.todoStart.checksum);
  await f.call('syncContentReceive', { versions: [altered] });
  assert.deepEqual(await f.send({ restore: true }), f.receipt('conflict'));
  assert.equal(await f.live(), null);
});

test('多级编辑后的跨代合并留给完整同步，删除重试不得代替人工处理', async t => {
  const f = await fixture(t);
  const { deletion: d, active: v, id } = f;
  assert.deepEqual(await f.send(), f.receipt('applied', d.id));
  const edit = makeContentVersion(id, [v.id], { ...v.value, title: '编辑一' }, 1800000000010);
  const next = makeContentVersion(id, [edit.id], { ...v.value, title: '编辑二' }, 1800000000020);
  const merge = makeContentVersion(id, [d.id, next.id], next.value, 1800000000030);
  await f.call('syncContentReceive', { versions: [edit, next, merge] });
  assert.deepEqual(await f.send(), f.receipt('conflict'));
  assert.equal(await f.live(), null);
});

test('新子卡阻止删除，桌面结构裁决保留原卡后仅确认裁决头', async t => {
  const f = await fixture(t, { child: true });
  assert.deepEqual(await f.send(), f.receipt('pending'));
  assert.equal((await f.live()).hasChildren, true);
  assert.equal((await f.call('get', { id: f.childId })).parentId, f.id);
  const outcome = await f.call('syncResolveStructure', {
    nodeId: f.id, headId: f.deletion.id, childIds: [f.childId], choice: 'local',
  });
  assert.equal(outcome.status, 'applied');
  assert.deepEqual(await f.send(), f.receipt('applied', outcome.versionId));
  assert.equal((await f.live()).hasChildren, true);
});

for (const keep of [true, false]) {
  test('并行编辑保留两端，桌面选择' + (keep ? '本机' : '删除') + '后重连回报双父版本', async t => {
    const f = await fixture(t);
    await f.call('rename', { id: f.id, title: '保留编辑' });
    for (let i = 0; i < 2; i++) assert.deepEqual(await f.send(), f.receipt('conflict'));
    const [entry] = await f.call('syncContentConflicts');
    const heads = entry.versions.map(v => v.id);
    assert.equal(heads.length, 2);
    assert.ok(heads.includes(f.deletion.id));
    const edit = entry.versions.find(v => v.id !== f.deletion.id);
    assert.equal(edit.value.title, '保留编辑');
    assert.equal(edit.value.todoStart.due, f.active.value.todoStart.due);
    assert.deepEqual(edit.value.todoStart.origin, f.active.value.todoStart.origin);
    assert.notEqual(edit.value.todoStart.checksum, f.active.value.todoStart.checksum);
    assert.equal((await f.live()).title, '保留编辑');
    const { versionId } = await f.call('syncChooseContent', {
      nodeId: f.id, heads, selected: keep ? edit.id : f.deletion.id,
    });
    const [merged] = await f.read([versionId]);
    assert.deepEqual(merged.parents, heads.sort());
    assert.equal(merged.value?.title ?? null, keep ? '保留编辑' : null);
    await f.restart();
    assert.deepEqual(await f.send(), f.receipt('applied', merged.id));
    assert.deepEqual(await f.send({ restore: true }), f.receipt('applied', merged.id));
    assert.equal((await f.live())?.title ?? null, keep ? '保留编辑' : null);
    assert.deepEqual(await f.call('syncContentConflicts'), []);
  });
}

async function choosePromotion(f) {
  assert.deepEqual(await f.send(), f.receipt('pending'));
  const [issue] = await f.call('syncContentConflicts');
  assert.equal(issue.reason, 'children');
  const outcome = await f.call('syncResolveStructure', {
    nodeId: f.id, headId: f.deletion.id, childIds: issue.ids, choice: 'incoming',
  });
  assert.equal(outcome.status, 'applied');
  assert.equal(outcome.versionId, makeContentVersion(f.id, [f.deletion.id], null).id);
  assert.equal(await f.live(), null);
  return outcome.versionId;
}

test('桌面明确选择提升两张子卡后删除，重启回读完整移位版本，任一子卡改动后不再确认', async t => {
  const f = await fixture(t, { child: 2 });
  const head = await choosePromotion(f);
  await f.restart();
  const receipt = await f.send({ moved: [], headId: f.deletion.id });
  const { moved, ...rest } = receipt;
  assert.deepEqual(rest, f.receipt('applied', head));
  assert.deepEqual(moved.map(item => item.nodeId), [f.childId, f.second].sort());
  for (const item of moved) {
    const { nodeId, before, after } = item;
    assert.deepEqual(item, { nodeId, before, after });
    const { versions } = await f.post({ ids: [before, after] }, '/sync/content/read');
    const [prior, current] = versions;
    assert.equal(prior.nodeId, nodeId);
    assert.equal(prior.id, before);
    assert.equal(prior.value.parentId, f.id);
    assert.equal(current.nodeId, nodeId);
    assert.equal(current.id, after);
    assert.deepEqual(current.parents, [before]);
    assert.equal(current.value.parentId, f.folderVersion.nodeId);
    assert.equal((await f.call('get', { id: nodeId })).parentId, current.value.parentId);
  }
  assert.deepEqual(await f.send(), receipt);
  await f.call('rename', { id: f.childId, title: '子卡又改过了' });
  assert.deepEqual(await f.send({ moved }), f.receipt('conflict'));
  assert.equal((await f.call('get', { id: f.childId })).title, '子卡又改过了');
});

test('删除的直接删除后继即使已经落地，也不能从对端请求推断本机移位裁决', async t => {
  const f = await fixture(t);
  const { deletion: d, id } = f;
  assert.deepEqual(await f.send(), f.receipt('applied', d.id));
  const next = makeContentVersion(id, [d.id], null, 1800000000300);
  await f.call('syncContentReceive', { versions: [next] });
  assert.equal((await f.call('syncContentApply')).applied, 1);
  const moved = [{ nodeId: f.folderVersion.nodeId, before: f.active.id, after: next.id }];
  assert.deepEqual(await f.send({ headId: next.id, moved }), f.receipt('conflict'));
  assert.equal(await f.send({ deletion: { ...d, moved } }), 400);
  assert.equal(await f.live(), null);
});

test('旧库只有回收站提升记录或裁决列表不全，拒绝把部分子卡当成完整回执', async t => {
  const f = await fixture(t, { child: 2 });
  await choosePromotion(f);
  const full = await f.send();
  assert.equal(full.moved.length, 2);
  const key = 'trashPromotedChildren:' + f.id;
  const db = await f.open();
  try {
    const { syncChoice, ...promotion } = db.getSetting(key);
    for (const choice of [undefined, { ...syncChoice, moved: full.moved.slice(1) },
      { ...syncChoice, moved: full.moved.map(() => full.moved[0]) }, { ...syncChoice, nodeId: f.childId }]) {
      db.setSetting(key, { ...promotion, syncChoice: choice });
      assert.deepEqual(await f.send(full), f.receipt('conflict'));
    }
  } finally { db.close(); }
});

for (const missing of [true, false]) {
  test('选中编辑分支时拒绝原待办起点' + (missing ? '丢失' : '变化') + '的双亲回执', async t => {
    const f = await fixture(t);
    const { active: v, deletion: d, id } = f;
    const value = { ...v.value, title: '来自另一台设备的编辑' };
    if (missing) delete value.todoStart;
    else value.todoStart = { ...value.todoStart, due: value.todoStart.due + 1 };
    const edit = makeContentVersion(id, [v.id], value, 1800000000100);
    await f.call('syncContentReceive', { versions: [edit] });
    assert.deepEqual(await f.send(), f.receipt('conflict'));
    const { versionId } = await f.call('syncChooseContent', { nodeId: id, heads: [d.id, edit.id], selected: edit.id });
    assert.equal(versionId, makeContentVersion(id, [d.id, edit.id], edit.value).id);
    assert.deepEqual(await f.send(), f.receipt('conflict'));
    assert.equal((await f.live()).title, value.title);
  });
}

test('删除分叉后才出现的待办起点不能作为原卡起点确认', async t => {
  const f = await fixture(t, { registered: false });
  const { active: v, deletion: d, id } = f;
  assert.equal(v.value.todoStart, undefined);
  const db = await f.open();
  try {
    const study = await StudyService.create(db);
    study.register(id);
  } finally { db.close(); }
  await f.call('rename', { id, title: '新登记' });
  assert.deepEqual(await f.send(), f.receipt('conflict'));
  const [entry] = await f.call('syncContentConflicts');
  const edit = entry.versions.find(item => item.id !== d.id);
  assert.ok(edit.value.todoStart);
  await f.call('syncChooseContent', { nodeId: id, heads: [d.id, edit.id], selected: edit.id });
  assert.deepEqual(await f.send(), f.receipt('conflict'));
  assert.equal((await f.live()).title, '新登记');
});

async function chooseChain(f, keep, versions) {
  const { id, deletion: d } = f;
  await f.call('syncContentReceive', { versions });
  assert.deepEqual(await f.send(), f.receipt('conflict'));
  const last = versions.at(-1);
  const { versionId, status } = await f.call('syncChooseContent', {
    nodeId: id, heads: [d.id, last.id], selected: keep ? last.id : d.id,
  });
  assert.equal(status, 'applied');
  return versionId;
}

for (const keep of [true, false]) {
  test('多级普通编辑与删除冲突，桌面明确选择' + (keep ? '编辑' : '删除') + '后跨重启确认实际落地头', async t => {
    const f = await fixture(t);
    const { id, active: v, deletion: d } = f;
    let prior = v;
    for (const title of ['第一次改名', '第二次改名', '最终—😀']) {
      await f.call('rename', { id, title });
      assert.deepEqual(await f.send(), f.receipt('conflict'));
      const [entry] = await f.call('syncContentConflicts');
      const edit = entry.versions.find(x => x.id !== d.id);
      assert.deepEqual(edit.parents, [prior.id]);
      assert.equal(edit.value.title, title);
      prior = edit;
    }
    const heads = [d.id, prior.id];
    const { versionId, status } = await f.call('syncChooseContent', {
      nodeId: id, heads, selected: keep ? prior.id : d.id,
    });
    assert.equal(status, 'applied');
    const expected = makeContentVersion(id, heads, keep ? prior.value : null);
    assert.equal(versionId, expected.id);
    await f.restart();
    for (const restore of [false, true]) {
      assert.deepEqual(await f.send({ restore }), f.receipt('applied', versionId));
      assert.deepEqual(await f.send({ restore, checkEditMirror: true }), f.receipt('applied', versionId));
      assert.equal((await f.live())?.title ?? null, keep ? '最终—😀' : null);
    }
    const [stored] = await f.read([versionId]);
    assert.deepEqual(stored.value, expected.value);
    if (keep) {
      await f.call('rename', { id, title: '裁决之后再次修改' });
      assert.deepEqual(await f.send(), f.receipt('conflict'));
      assert.equal((await f.live()).title, '裁决之后再次修改');
    }
  });

  test('收到与人工裁决同形的多级合并并完成普通应用，仍无本地选择凭据 ' + keep, async t => {
    const f = await fixture(t);
    const { id, active: v, deletion: d } = f;
    const first = makeContentVersion(id, [v.id], { ...v.value, title: '一' });
    const last = makeContentVersion(id, [first.id], { ...v.value, title: '二' });
    const merged = makeContentVersion(id, [last.id, d.id], keep ? last.value : null);
    await f.call('syncContentReceive', { versions: [d, first, last, merged] });
    const probe = { checkEditMirror: true, editMirrorId: v.id };
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await f.send(probe), f.receipt('conflict'));
      assert.equal((await f.live()).title, v.value.title);
    }
    assert.equal((await f.call('syncContentApply')).applied, 1);
    assert.deepEqual(await f.send({ selected: keep ? last.id : d.id, headId: merged.id }), f.receipt('conflict'));
    for (const checkEditMirror of [false, 'true', 1])
      assert.deepEqual(await f.send({ checkEditMirror }), f.receipt('conflict'));
    f.protect(true);
    assert.deepEqual(await f.send({ ...probe, protectedIds: [] }), f.receipt('conflict'));
    f.protect(false);
    await f.restart();
    assert.deepEqual(await f.send(probe), { ...f.receipt('conflict'), editMirrorId: merged.id });
    assert.equal((await f.live())?.title ?? null, keep ? '二' : null);
    if (keep) {
      await f.call('rename', { id, title: '晚于镜像的本机修改' });
      assert.deepEqual(await f.send(probe), f.receipt('conflict'));
      assert.equal((await f.live()).title, '晚于镜像的本机修改');
    }
    const branch = makeContentVersion(id, [first.id], { ...v.value, title: '另一支' });
    await f.call('syncContentReceive', { versions: [branch] });
    assert.deepEqual(await f.send(probe), f.receipt('conflict'));
  });

  test('多级中途改写待办起点后恢复原值，桌面选完也不能跨越异常历史 ' + keep, async t => {
    const f = await fixture(t);
    const { id, active: v } = f;
    const first = makeContentVersion(id, [v.id], { ...v.value, title: '中间',
      todoStart: { ...v.value.todoStart, due: v.value.todoStart.due + 1 } });
    const last = makeContentVersion(id, [first.id], { ...v.value, title: '看似正常' });
    await chooseChain(f, keep, [first, last]);
    assert.deepEqual(await f.send(), f.receipt('conflict'));
    assert.deepEqual(await f.send({ checkEditMirror: true }), f.receipt('conflict'));
  });
}

test('中途改变位置、含附件或存在合并旁支，不能用多级选择代替完整同步', async t => {
  for (const mode of ['position', 'asset', 'branch']) {
    const f = await fixture(t);
    const { id, active: v } = f;
    const first = makeContentVersion(id, [v.id], { ...v.value, title: '中间',
      ...(mode === 'position' ? { position: v.value.position + 1 } : {}),
      ...(mode === 'asset' ? { content: '[[asset:' + 'a'.repeat(64) + ']]' } : {}) });
    const next = makeContentVersion(id, [v.id], { ...v.value, title: '分支' });
    const last = makeContentVersion(id, mode === 'branch' ? [first.id, next.id] : [first.id],
      { ...v.value, title: '已回到原位' });
    await chooseChain(f, true, mode === 'branch' ? [first, next, last] : [first, last]);
    assert.deepEqual(await f.send(), f.receipt('conflict'));
  }
});

test('多级选择只写入尚未落地时不确认，应用后校对本机选择、序号和索引代次', async t => {
  const f = await fixture(t);
  const { id, active: v, deletion: d } = f;
  const first = makeContentVersion(id, [v.id], { ...v.value, title: '甲' });
  const last = makeContentVersion(id, [first.id], { ...v.value, title: '乙' });
  await f.call('syncContentReceive', { versions: [last, first] });
  assert.deepEqual(await f.send(), f.receipt('conflict'));
  const db = await f.open();
  try {
    const journal = new ContentJournal(db);
    const selected = journal.choose(id, [d.id, last.id], d.id);
    assert.deepEqual(await f.send({ checkEditMirror: true }), f.receipt('conflict'));
    assert.deepEqual(await f.send(), f.receipt('conflict'));
    assert.equal((await f.live()).title, v.value.title);
    assert.equal((await f.call('syncContentApply')).applied, 1);
    assert.deepEqual(await f.send(), f.receipt('applied', selected.id));
    const key = 'syncContentEditChoice:' + id;
    const original = db.getSetting(key);
    for (const change of [{ seq: original.seq - 1 }, { indexId: '已换库' }, { selectedId: last.id },
      { start: null }, { nodeId: f.folderVersion.nodeId }]) {
      db.setSetting(key, { ...original, ...change });
      assert.deepEqual(await f.send(), f.receipt('conflict'));
      assert.deepEqual(await f.send({ checkEditMirror: true }), f.receipt('conflict'));
    }
    db.setSetting(key, null);
    assert.deepEqual(await f.send({ checkEditMirror: true }), f.receipt('conflict'));
    db.setSetting(key, original);
    assert.deepEqual(await f.send(), f.receipt('applied', selected.id));
    const branch = makeContentVersion(id, [first.id], { ...v.value, title: '另一个分支' });
    journal.receive([branch]);
    assert.deepEqual(await f.send(), f.receipt('conflict'));
    assert.equal(await f.live(), null);
  } finally { db.close(); }
});

test('带历史删除需要对端能力和逐卡历史摘要，缺失、错档、已撤销都不写删除版本', async t => {
  const f = await fixture(t);
  const digest = ids => require('node:crypto').createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  const event = '历史—1';
  assert.equal((await f.post({}, '/sync/ping')).contentDeleteHistory, 1);
  const db = await f.open();
  try {
    db.query('INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES(?,?,?,?,?,?,?)')
      .run(event, f.id, Date.now(), 'read', '{}', '{}', null);
  } finally { db.close(); }
  for (const historyDigest of [false, null, [], 'x', 'f'.repeat(65)]) assert.equal(await f.send({ historyDigest }), 400);
  for (const historyDigest of [undefined, digest([]), digest(['错档'])]) {
    assert.deepEqual(await f.send({ historyDigest }), f.receipt('pending'));
    assert.deepEqual(await f.read([f.deletion.id]), []);
  }
  const historyDigest = digest([event]);
  f.protect(true);
  assert.deepEqual(await f.send({ historyDigest }), { ...f.receipt('pending'), historyDigest });
  assert.deepEqual(await f.read([f.deletion.id]), []);
  f.protect(false);
  const other = await f.open();
  try { other.query('UPDATE reading_log SET undone_at=? WHERE event_id=?').run(Date.now(), event); }
  finally { other.close(); }
  assert.deepEqual(await f.send({ historyDigest }), f.receipt('pending'));
  assert.deepEqual(await f.read([f.deletion.id]), []);
  assert.equal((await f.live()).title, f.active.value.title);
});

test('旧端编辑中暂存删除后出现新事件，重开与普通队列重试不能跳过历史检查', async t => {
  const f = await fixture(t);
  f.protect(true);
  assert.deepEqual(await f.send(), f.receipt('pending'));
  assert.deepEqual(await f.read([f.deletion.id]), [f.deletion]);
  const db = await f.open();
  try {
    db.query('INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES(?,?,?,?,?,?,?)')
      .run('late', f.id, Date.now(), 'later', '{}', '{}', null);
  } finally { db.close(); }
  await f.restart();
  f.protect(false);
  assert.deepEqual(await f.send(), f.receipt('pending'));
  const other = await f.open();
  try {
    const journal = new ContentJournal(other);
    journal.applyPending();
    assert.equal(journal.apply(f.id).status, 'pending');
    assert.equal(other.getNode(f.id).title, f.active.value.title);
  } finally { other.close(); }
});

test('附件文字回传保留父版本和图片，重发不产生第二个版本，拒绝借用其他卡片的引用', async t => {
  const f = await fixture(t, { image: true });
  const path = '/sync/content/image-text';
  assert.equal((await f.post({}, '/sync/ping')).imageText, 1);
  const data = { parent: f.active.id, node: f.id, title: '新标题', content: '修改' + f.active.value.content, answer: '新答案' };
  for (const invalid of [
    { node: f.folderVersion.nodeId }, { parent: f.folderVersion.id }, { title: 3 },
    { content: data.content.replace('a'.repeat(64), 'b'.repeat(64)) },
    { answer: data.content }, { content: '新正文' },
  ]) assert.equal(await f.post({ ...data, ...invalid }, path), 400);
  const reply = await f.post(data, path);
  assert.match(reply.id, /^[0-9a-f]{64}$/);
  await f.restart();
  assert.deepEqual(await f.post(data, path), reply);
  const [row] = await f.read([reply.id]);
  assert.deepEqual(row.parents, [data.parent]);
  assert.equal(row.value.content, data.content);
  assert.equal(row.value.answer, data.answer);
  assert.equal(row.value.title, data.title);
  assert.equal(row.value.parentId, f.active.value.parentId);
});

test('关闭正文同步时不声明也不接受附件文字回传', async t => {
  const f = await fixture(t, { contentSync: false });
  assert.equal((await f.post({}, '/sync/ping')).imageText, undefined);
  assert.equal(await f.post({}, '/sync/content/image-text'), 404);
});

test('附件移面必须明确声明，禁止换图、复制或篡改，允许移除最后一张图', async t => {
  const f = await fixture(t, { image: true });
  const path = '/sync/content/image-text';
  assert.equal((await f.post({}, '/sync/ping')).imageLayout, 1);
  const marker = f.active.value.content.slice(3);
  const data = { parent: f.active.id, node: f.id, title: '移图', content: '新题', answer: '新答'+marker };
  assert.equal(await f.post(data, path), 400);
  for (const answer of [marker+marker,marker.replace('a'.repeat(64),'b'.repeat(64)),marker.replace(']]','|320]]')]) {
    assert.equal(await f.post({...data,answer,imageLayout:true},path),400);
  }
  const moved = await f.post({...data,imageLayout:true},path);
  assert.match(moved.id,/^[0-9a-f]{64}$/);
  const removed = await f.post({...data,parent:moved.id,answer:'新答',imageLayout:true},path);
  const [last] = await f.read([removed.id]);
  assert.deepEqual(last.parents,[moved.id]);
  assert.equal(last.value.answer,'新答');
});
