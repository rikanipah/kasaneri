const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, existsSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { EventEmitter } = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { Worker } = require('node:worker_threads');
const {
  DEFAULT_SETTINGS,
  DatabaseClient,
  Repository,
  createLibraryEntry,
  setActiveLibrary,
  resolveLibraryPaths,
  openLibraryV48,
  StudyService,
  extractLibraryPackage,
} = require('../dist/storage-test.cjs');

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

test('S03 整库及选卡导出勾选框，实际打包、跨库写入与取消保护', async t => {
  const root = mkdtempSync(join(tmpdir(), 's03-export-ipc-')),
    stateDir = join(root, 'state'),
    dataDir = join(root, 'data');
  let client;
  t.after(async () => {
    await client?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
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
  const deniedPath = join(root, 'denied.kasaneri');
  for (const [suffix, payload] of [
    ['', deniedPath],
    ['-cards', { ids: [id], mode: 'keep', target: 'file', targetPath: deniedPath }],
    ['-to-library', source.created.id],
  ]) {
    const exportAction = handlers.get('reading:libraries-export' + suffix);
    await assert.rejects(exportAction({ sender: new EventEmitter() }, payload), /无效请求/);
  }
  assert.equal(existsSync(deniedPath), false);
  assert.equal(dialogCount, 0);
  assert.equal(calls, 0);
  for (const selected of [false, true]) {
    for (choice of [null, false, true]) {
      const path = join(root, 'out-' + selected + '-' + choice + '.kasaneri');
      const target = await create('Target' + selected + choice, 9);
      const options = { ids: [id], mode: 'keep', targetPath: path, targetLibraryId: target.created.id };
      const prior = calls;
      const file = selected ? await invoke('-cards', { ...options, target: 'file' }) : await invoke('', path);
      const direct = selected
        ? await invoke('-cards', { ...options, target: 'library' })
        : await invoke('-to-library', target.created.id);
      if (choice === null) {
        assert.ok(file.cancelled && direct.cancelled);
        assert.equal(calls, prior);
        assert.equal(existsSync(path), false);
        continue;
      }
      assert.ok(file.ok && direct.ok);
      const pkg = await extractLibraryPackage(path);
      try {
        for (const dir of [pkg.libraryDir, target.libraryDir]) {
          const db = new Repository(dir);
          try {
            assert.equal(
              db.getSetting('studySettings')?.readingPerDay,
              dir === pkg.libraryDir ? (choice ? 37 : undefined) : 9,
            );
            const card = db.query("select id,parent_id from nodes where title='Source'").get();
            if (dir === target.libraryDir) {
              const batch = db.query('SELECT b.title,b.parent_id FROM nodes f JOIN nodes b ON b.id=f.parent_id WHERE f.id=?').get(card.parent_id);
              assert.equal(batch.title, '导入(1)');
              assert.equal(batch.parent_id, 'folder:unfiled');
            }
            assert.equal(
              db.getSetting('readingPendingGrade:' + card.id).childId,
              db.query("SELECT id FROM nodes WHERE parent_id=? AND title='摘录'").get(card.id).id,
            );
            assert.deepEqual(db.getSetting('todoOrigin:' + card.id), { read: 7, later: 3, sort: 2, paused: false });
          } finally {
            db.close();
          }
        }
      } finally {
        await pkg.cleanup();
      }
    }
  }
  choice = null;
  const path = join(root, 'cancel.kasaneri');
  assert.ok((await invoke('-cards', { mode: 'move', ids: [id], target: 'file', targetPath: path })).cancelled);
  assert.equal(sender.listenerCount('did-start-loading'), 0);
  assert.equal(dialogCount, 13);
  choice = true;
  switched = true;
  await assert.rejects(invoke('', path), /切换/);
  assert.equal(existsSync(path), false);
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

for (const include of [false, true]) {
  test('S03 选卡移动到文件' + (include ? '携带' : '排除') + '参数，发布与删源失败后重试、解包并导入新库', async t => {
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
    let review, todo, kept, deck;
    try {
      db.setSetting('studySettings', { readingPerDay: 37, desiredRetention: 0.93, maximumInterval: 1234 });
      const study = await StudyService.create(db);
      const parentId = db.create({ kind: 'folder', title: '同目录' }).node.id;
      deck = db.zones.createContainer('review', '选中牌组');
      await study.hierarchyChanged();
      await study.saveDeckConfig({ folderId: deck, overrides: { desiredRetention: 0.82 } });
      function add(kind, title) {
        const id = db.create({ parentId, kind, title, content: '正文', answer: kind === 'cloze' ? '答案' : '' }).node.id;
        study.register(id);
        if (kind === 'cloze') study.setEnabled(id, true);
        return id;
      }
      review = add('cloze', '移动复习');
      todo = add('topic', '移动待办');
      kept = add('cloze', '保留原卡');
      db.zones.moveCards('review', [review], deck);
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
    assert.equal(original.reviewLog.length, 2);
    assert.equal(original.readingLog.length, 1);
    assert.equal(original.presets.find(row => row.folder_id === deck) !== undefined, true);
    const selected = [review, todo];
    function checkRows(actual, ids) {
      for (const k of ['cards','reviews','reading','reviewLog','readingLog']) {
        assert.deepEqual(actual[k], original[k].filter(row => ids.includes(row.node_id ?? row.id)), k);
      }
    }
    const owner = {}, sender = new EventEmitter(), handlers = new Map();
    const changes = [], broadcasts = [];
    let phase = 'before', path, staged = false, replaced = 0, released = 0, removals = 0, imports = 0;
    const register = transferRegistration({
      showMessageBox: async (win, opts) => {
        assert.equal(win, owner);
        if (opts.cancelId === 2) {
          imports++;
          return { response: 1 }; // 两份包重导均明确选“采用”，不让跳过参数掩盖泄漏。
        }
        assert.equal(opts.checkboxChecked, false);
        assert.match(opts.checkboxLabel, /FSRS/);
        return { response: 0, checkboxChecked: include };
      },
    });
    register({ handle: (name, fn) => handlers.set(name, fn) }, {
      stateDir, getPaths: () => ({ dataDir, libraryDir }),
      windows: {
        windowOf: who => who === sender ? owner : null,
        isWorkspaceWindow: win => win === owner,
        broadcastMain: (...args) => broadcasts.push(args),
      },
      locks: { snapshot: fn => fn(), target: assert.fail },
      services: {
        prepareCardMove: async (who, cards) => {
          assert.equal(who, sender);
          assert.deepEqual([...cards].sort(), [...selected].sort());
          return { assertValid() {}, release() { released++; } };
        },
        call: async (action, payload) => {
          // 在发布后的选区复核期间替换普通文件。Worker 必须核对复核前固定的文件凭据。
          if (action === 'exportCardsStage' && payload.previewRemoval && phase === 'changed' && existsSync(path) && !replaced) {
            renameSync(path, join(root, 'original.kasaneri'));
            writeFileSync(path, 'ordinary replacement');
            replaced++;
          }
          if (action === 'removeExportedCards') {
            removals++;
            assert.equal(payload.file.path, path);
            assert.deepEqual(inspectMove(libraryDir), original);
            if (phase === 'changed') {
              assert.equal(replaced, 1);
              return client.request(action, payload);
            }
            const pkg = await extractLibraryPackage(path);
            try {
              const copy = inspectMove(pkg.libraryDir);
              checkRows(copy, selected);
              for (const key of ['readingPerDay','desiredRetention','maximumInterval']) {
                assert.equal(copy.settings[key], include ? original.settings[key] : undefined, key);
              }
              assert.deepEqual(copy.presets, include ? original.presets.filter(row => row.folder_id === deck) : []);
            } finally {
              await pkg.cleanup();
            }
          }
          const result = await client.request(action, payload);
          if (action === 'exportCardsStage' && !payload.previewRemoval) staged = true;
          else if (action === 'exportCardsStage' && staged && phase === 'before') sender.emit('did-start-loading');
          return result;
        },
      },
      notifyLocalChange: action => changes.push(action),
    });
    const move = async name => {
      phase = name;
      staged = false;
      path = join(root, name + '.kasaneri');
      return handlers.get('reading:libraries-export-cards')({ sender }, {
        ids: selected, target: 'file', targetPath: path, mode: 'move',
      });
    };
    await assert.rejects(move('before'), /无效请求/);
    assert.ok(staged);
    assert.equal(existsSync(path), false);
    assert.equal(removals, 0);
    assert.deepEqual(inspectMove(libraryDir), original);
    await assert.rejects(move('changed'), /原卡片未删除|original cards were not removed|No originals were removed/i);
    assert.equal(removals, 1);
    assert.equal(replaced, 1);
    assert.equal(readFileSync(path, 'utf8'), 'ordinary replacement');
    assert.deepEqual(inspectMove(libraryDir), original);
    assert.deepEqual(changes, []);
    assert.deepEqual(broadcasts, []);
    const result = await move('ok');
    assert.equal(result.ok, true);
    assert.equal(result.path, path);
    assert.equal(result.cards, 2);
    assert.equal(result.removed, 2);
    assert.equal(removals, 2);
    assert.equal(released, 3);
    assert.equal(sender.listenerCount('did-start-loading'), 0);
    assert.deepEqual(changes, ['removeExportedCards']);
    assert.deepEqual(broadcasts, [['reading:node-removed', null, null], ['reading:study-changed', false, true, true]]);
    const after = inspectMove(libraryDir);
    checkRows(after, [kept]);
    assert.deepEqual(after.settings, original.settings);
    assert.deepEqual(after.presets, original.presets);
    const imported = await handlers.get('reading:libraries-import-new')({ sender }, path);
    assert.equal(imported.ok, true);
    assert.equal(imports, 1);
    const dir = resolveLibraryPaths(dataDir, imported.created).libraryDir;
    const restored = inspectMove(dir);
    checkRows(restored, selected);
    assert.deepEqual(restored.presets, include ? original.presets.filter(row => row.folder_id === deck) : []);
    for (const key of ['readingPerDay','desiredRetention','maximumInterval']) {
      assert.equal(restored.settings[key], include ? original.settings[key] : DEFAULT_SETTINGS[key], key);
    }
    const reopened = (await openLibraryV48(dir, join(root, 'backup'), Date.now())).repository;
    try {
      const service = await StudyService.create(reopened);
      assert.equal(service.cardInfo({ id: review }).settings.desiredRetention, include ? 0.82 : DEFAULT_SETTINGS.desiredRetention);
    } finally {
      reopened.close();
    }
  });
}
