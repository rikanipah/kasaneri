const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const {
  DatabaseClient,
  Repository,
  createLibraryEntry,
  setActiveLibrary,
  resolveLibraryPaths,
  openLibraryV48,
  StudyService,
  extractLibraryPackage,
} = require('../dist/storage-test.cjs');

function attachExportWindow(owner, sender, dialog) {
  const ipc = new EventEmitter(), mainFrame = {};
  owner.webContents = Object.assign(sender, {
    ipc, mainFrame, isDestroyed: () => false, isLoadingMainFrame: () => false,
    send(channel, token, options) {
      assert.equal(channel, 'reading:export-parameters');
      dialog.showMessageBox(owner, options).then(({ response, checkboxChecked }) => {
        ipc.emit('reading:export-choice', { senderFrame: {} }, token, 0, !checkboxChecked);
        ipc.emit('reading:export-choice', { senderFrame: mainFrame }, 'stale', 0, !checkboxChecked);
        ipc.emit('reading:export-choice', { senderFrame: mainFrame }, token, response, checkboxChecked);
        assert.equal(ipc.listenerCount('reading:export-choice'), 0);
      });
    },
  });
}

function transferRegistration(dialog) {
  const code = require('esbuild').buildSync({
    entryPoints: [resolve('src/app/library-host/transfer-ipc.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
  }).outputFiles[0].text;
  const compiled = { exports: {} };
  new Function('module', 'exports', 'require', code)(compiled, compiled.exports, name =>
    name === 'electron' ? { dialog } : name === 'sharp' ? {} : require(name),
  );
  return compiled.exports.registerLibraryTransferIpc;
}

// 依据 md/对齐/01-数据.md:162：保留整库 .kn 备份导出，取消选卡局部导出与跨库直接传输。
test('S03 整库备份导出勾选框、实际打包与取消保护，旧局部导出通道一律拦截', async t => {
  const root = mkdtempSync(join(tmpdir(), 's03-export-ipc-')),
    stateDir = join(root, 'state'),
    dataDir = join(root, 'data');
  let client;
  t.after(async () => {
    await client?.close();
    rmSync(root, { recursive: true, maxRetries: 3 });
  });
  const create = async (name, limit) => {
    const { created } = createLibraryEntry(stateDir, dataDir, name);
    const { libraryDir } = resolveLibraryPaths(dataDir, created);
    const { repository: db } = await openLibraryV48(libraryDir, join(root, 'backup'), Date.now());
    try {
      db.setSetting('studySettings', { readingPerDay: limit, readingInitialDays: 8 });
      const study = await StudyService.create(db);
      const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
      const id = db.create({ kind: 'topic', parentId, title: name, content: '正文' }).node.id;
      study.register(id);
      db.setSetting('todoOrigin:' + id, { read: 7, later: 3, sort: 2, paused: false });
      if (name === 'Source') {
        const childId = db.create({ kind: 'material', parentId: id, title: '摘录', content: '摘录内容' }).node.id;
        study.register(childId);
        db.setSetting('readingPendingGrade:' + id, { childId, triggeredAt: 123 });
      }
      return { created, libraryDir, id };
    } finally {
      db.close();
    }
  };
  const source = await create('Source', 37);
  setActiveLibrary(stateDir, source.created.id);
  const { libraryDir, id } = source;
  client = new DatabaseClient(
    new Worker(resolve(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
    }),
    () => {},
  );
  await client.ready;
  let choice = null,
    switched = false,
    dialogCount = 0,
    calls = 0;
  const owner = {},
    sender = new EventEmitter(),
    handlers = new Map(),
    ipc = { handle: (k, fn) => handlers.set(k, fn) };
  const dialog = {
    showMessageBox: async (win, opts) => {
      dialogCount++;
      assert.equal(win, owner);
      assert.equal(opts.checkboxChecked, false);
      assert.match(opts.checkboxLabel, /FSRS/);
      assert.equal(opts.cancelId, 1);
      return { response: choice === null ? 1 : 0, checkboxChecked: choice === true };
    },
  };
  attachExportWindow(owner, sender, dialog);
  transferRegistration(dialog)(ipc, {
    stateDir,
    getPaths: () => ({ dataDir, libraryDir: switched ? 'other' : libraryDir }),
    windows: { windowOf: source => source === sender ? owner : null, isWorkspaceWindow: win => win === owner },
    locks: { snapshot: fn => fn(), target: (_, fn) => fn() },
    services: {
      call: (...args) => {
        calls++;
        return client.request(...args);
      },
      prepareCardMove: assert.fail,
    },
    notifyLocalChange: () => {},
  });
  const invoke = (suffix, payload) => handlers.get('reading:libraries-export' + suffix)({ sender }, payload);
  const deniedPath = join(root, 'denied.kn');
  await assert.rejects(handlers.get('reading:libraries-export')({ sender: new EventEmitter() }, deniedPath), /无效请求/);
  assert.equal(existsSync(deniedPath), false);
  assert.equal(dialogCount, 0);
  assert.equal(calls, 0);
  // 旧选卡导出与跨库直接传输通道直接拦截，不打开导出参数框、不写文件、不调用 worker。
  const target = await create('Target', 9);
  for (const [suffix, payload] of [
    ['-cards', { ids: [id], mode: 'keep', target: 'file', targetPath: join(root, 'copy.kn') }],
    ['-cards', { ids: [id], mode: 'move', target: 'file', targetPath: join(root, 'cut.kn') }],
    ['-cards', { ids: [id], mode: 'keep', target: 'library', targetLibraryId: target.created.id }],
    ['-to-library', target.created.id],
  ]) {
    await assert.rejects(invoke(suffix, payload), /已取消资料库合并与局部传输/);
  }
  assert.equal(existsSync(join(root, 'copy.kn')), false);
  assert.equal(existsSync(join(root, 'cut.kn')), false);
  assert.equal(dialogCount, 0);
  assert.equal(calls, 0);
  for (choice of [null, false, true]) {
    const path = join(root, 'out-' + choice + '.kn');
    const prior = calls;
    const file = await invoke('', path);
    if (choice === null) {
      assert.ok(file.cancelled);
      assert.equal(calls, prior);
      assert.equal(existsSync(path), false);
      continue;
    }
    assert.ok(file.ok);
    const pkg = await extractLibraryPackage(path);
    try {
      const db = new Repository(pkg.libraryDir);
      try {
        assert.equal(db.getSetting('studySettings')?.readingPerDay, choice ? 37 : undefined);
        const card = db.query("select id,parent_id from nodes where title='Source'").get();
        assert.ok(card);
        assert.equal(
          db.getSetting('readingPendingGrade:' + card.id).childId,
          db.query("SELECT id FROM nodes WHERE parent_id=? AND title='摘录'").get(card.id).id,
        );
        assert.deepEqual(db.getSetting('todoOrigin:' + card.id), { read: 7, later: 3, sort: 2, paused: false });
      } finally {
        db.close();
      }
    } finally {
      await pkg.cleanup();
    }
    // 整库备份不写入其他资料库。
    const targetDb = new Repository(target.libraryDir);
    try {
      assert.equal(targetDb.getSetting('studySettings').readingPerDay, 9);
      assert.equal(targetDb.query("SELECT count(*) n FROM nodes WHERE kind<>'folder'").get().n, 1);
      assert.equal(targetDb.query("SELECT title FROM nodes WHERE kind<>'folder'").get().title, 'Target');
    } finally {
      targetDb.close();
    }
  }
  choice = null;
  const cancelPath = join(root, 'cancel.kn');
  assert.ok((await invoke('', cancelPath)).cancelled);
  assert.equal(existsSync(cancelPath), false);
  assert.equal(dialogCount, 4);
  choice = true;
  switched = true;
  await assert.rejects(invoke('', join(root, 'switched.kn')), /切换/);
  assert.equal(existsSync(join(root, 'switched.kn')), false);
});

// 读取源库和未初始化的压缩包，避免建库补齐默认值掩盖参数泄漏。
function inspectMove(dir) {
  const db = new DatabaseSync(join(dir, 'library.sqlite'), { readOnly: true });
  try {
    db.prepare('ATTACH DATABASE ? AS hist').run(join(dir, 'history.sqlite'));
    db.exec('PRAGMA query_only=ON');
    const rows = sql => db.prepare(sql).all();
    return {
      settings: JSON.parse(db.prepare("SELECT value FROM settings WHERE key='studySettings'").get()?.value ?? '{}'),
      presets: rows('SELECT folder_id, overrides FROM deck_settings ORDER BY folder_id'),
      cards: rows("SELECT id,title,content,answer FROM nodes WHERE kind<>'folder' ORDER BY id"),
      reviews: rows('SELECT node_id,state,due_at,revision,review_deck_id FROM review_cards ORDER BY node_id'),
      reading: rows('SELECT node_id,due_at,interval_ms,reps FROM reading_state ORDER BY node_id'),
      reviewLog: rows('SELECT * FROM hist.review_log ORDER BY event_id'),
      readingLog: rows('SELECT * FROM hist.reading_log ORDER BY event_id'),
    };
  } finally {
    db.close();
  }
}

// 依据 md/对齐/01-数据.md:162：取消桌面端剪切/复制局部导出；整库 .kn 导出与独立新库导入仍可用。
test('S03 旧选卡剪切导出与并入当前库通道拦截，整库备份仍可导出并导入为独立新库', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-s03-file-move-'));
  const stateDir = join(root, 'state'), dataDir = join(root, 'data');
  let client;
  t.after(async () => {
    try {
      await client?.close();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const { created } = createLibraryEntry(stateDir, dataDir, 'MoveSource');
  setActiveLibrary(stateDir, created.id);
  const { libraryDir } = resolveLibraryPaths(dataDir, created);
  const { repository: db } = await openLibraryV48(libraryDir, join(root, 'backup'), Date.now());
  let review, todo, kept;
  try {
    db.setSetting('studySettings', { readingPerDay: 37, desiredRetention: 0.93, maximumInterval: 1234 });
    const study = await StudyService.create(db);
    const parentId = db.create({ kind: 'folder', title: '同目录' }).node.id;
    function add(kind, title) {
      const id = db.create({ parentId, kind, title, content: '正文', answer: kind === 'cloze' ? '答案' : '' }).node.id;
      study.register(id);
      if (kind === 'cloze') study.setEnabled(id, true);
      return id;
    }
    review = add('cloze', '移动复习');
    todo = add('topic', '移动待办');
    kept = add('cloze', '保留原卡');
    for (const id of [review, todo, kept]) {
      const mode = id === todo ? 'reading' : 'cards';
      study.start(null, mode);
      const { item, sessionId } = study.focus(id, mode);
      assert.equal(item.id, id);
      study.grade({ sessionId, revision: item.revision, token: item.token, ...(id === todo ? { action: 'read' } : { rating: 4 }) });
      study.stop(mode);
    }
  } finally {
    db.close();
  }
  client = new DatabaseClient(new Worker(resolve(__dirname, '../dist/worker.cjs'), {
    workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
  }), () => {});
  await client.ready;
  const original = inspectMove(libraryDir);
  const owner = {}, sender = new EventEmitter(), handlers = new Map();
  const changes = [], broadcasts = [];
  const dialog = {
    showMessageBox: async (_win, opts) =>
      opts.cancelId === 2 ? { response: 1, checkboxChecked: true } : { response: 0, checkboxChecked: true },
    showSaveDialog: async () => { throw Error('cancelled channel must not open save dialog'); },
    showOpenDialog: async () => { throw Error('cancelled channel must not open open dialog'); },
  };
  attachExportWindow(owner, sender, dialog);
  const register = transferRegistration(dialog);
  register({ handle: (name, fn) => handlers.set(name, fn) }, {
    stateDir, getPaths: () => ({ dataDir, libraryDir }),
    windows: {
      windowOf: who => who === sender ? owner : null,
      isWorkspaceWindow: win => win === owner,
      broadcastMain: (...args) => broadcasts.push(args),
    },
    locks: { snapshot: fn => fn(), target: assert.fail },
    services: {
      prepareCardMove: assert.fail,
      call: async () => { throw Error('cancelled channel must not call worker'); },
    },
    notifyLocalChange: action => changes.push(action),
  });
  const selected = [review, todo];
  for (const [channel, payload] of [
    ['reading:libraries-export-cards', { ids: selected, target: 'file', targetPath: join(root, 'cut.kn'), mode: 'move' }],
    ['reading:libraries-export-cards', { ids: selected, target: 'file', targetPath: join(root, 'copy.kn'), mode: 'keep' }],
    ['reading:libraries-export-to-library', created.id],
    ['reading:libraries-import-merge', join(root, 'merge.kn')],
  ]) {
    await assert.rejects(handlers.get(channel)({ sender }, payload), /已取消资料库合并与局部传输/);
  }
  assert.equal(existsSync(join(root, 'cut.kn')), false);
  assert.equal(existsSync(join(root, 'copy.kn')), false);
  assert.deepEqual(inspectMove(libraryDir), original);
  assert.deepEqual(changes, []);
  assert.deepEqual(broadcasts, []);
  assert.equal(sender.listenerCount('did-start-loading'), 0);

  // 整库备份导出后仍可作为独立新库导入，卡片与学习参数完整保留。
  const backup = join(root, 'backup.kn');
  const exported = await handlers.get('reading:libraries-export')({ sender }, backup);
  assert.equal(exported.ok, true);
  assert.equal(exported.path, backup);
  const imported = await handlers.get('reading:libraries-import-new')({ sender }, backup);
  assert.equal(imported.ok, true);
  assert.ok(imported.created);
  assert.notEqual(imported.created.sharedId, created.sharedId);
  const dir = resolveLibraryPaths(dataDir, imported.created).libraryDir;
  const restored = inspectMove(dir);
  assert.equal(restored.cards.length, original.cards.length);
  assert.equal(restored.settings.readingPerDay, 37);
  assert.equal(restored.reviews.length, original.reviews.length);
  assert.equal(restored.reviewLog.length, original.reviewLog.length);
  assert.equal(restored.readingLog.length, original.readingLog.length);
  const restoredDb = new Repository(dir);
  try {
    const study = await StudyService.create(restoredDb);
    assert.equal(study.cardInfo({ id: review }).settings.desiredRetention, 0.93);
  } finally {
    restoredDb.close();
  }
});
