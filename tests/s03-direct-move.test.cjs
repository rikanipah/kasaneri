/** 跨库复制与移动沿用参数选择。失败后只允许按同一选择复用提交收据。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Worker } = require('node:worker_threads');
const { Repository, StudyService, DatabaseClient, migrateNodePriorityV48 } = require('../dist/storage-test.cjs');

function inspect(dir, fn) {
  const db = new Repository(dir);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function setup(t, blockCleanup) {
  const root = mkdtempSync(join(tmpdir(), 's03-direct-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const source = join(root, 'source'),
    target = join(root, 'target');
  for (const dir of [source, target]) {
    inspect(dir, db => {
      db.setSetting('seedLibraryV2', true);
      migrateNodePriorityV48(db);
    });
    inspect(dir, db => {
      assert.ok(db.ascendingTodoPriority);
      db.setSetting('studySettings', { readingPerDay: dir === source ? 37 : 19, desiredRetention: 0.9 });
      db.setSetting('localMarker', dir);
    });
  }
  const db = new Repository(source);
  let id;
  try {
    const folder = db.ensureDefaultFolder();
    const deck = db.zones.createContainer('review', '源牌组');
    const study = await StudyService.create(db);
    await study.saveDeckConfig({ folderId: deck, overrides: { desiredRetention: 0.94 } });
    id = db.create({ parentId: folder, kind: 'cloze', title: '选中卡', content: '正文', answer: '答案' }).node.id;
    study.register(id, deck);
    study.setEnabled(id, true);
    db.create({ parentId: folder, kind: 'topic', title: '留在来源' });
    if (blockCleanup)
      db.db.exec(`CREATE TRIGGER postpone BEFORE DELETE ON nodes
      WHEN OLD.kind='cloze' BEGIN SELECT RAISE(ABORT,'s03-postpone'); END`);
  } finally {
    db.close();
  }
  const route = {
    id: 'a',
    sharedId: 'a1',
    libraryDir: source,
    destination: { id: 'b', sharedId: 'b1', libraryDir: target },
  };
  let serial = 0;
  async function transfer(adoptParameters) {
    const client = new DatabaseClient(
      new Worker(join(__dirname, '../dist/worker.cjs'), {
        workerData: { libraryDir: source, trashDir: join(root, 'trash') },
      }),
      () => {},
    );
    try {
      await client.ready;
      const phase = join(root, 'stage-' + ++serial);
      const staged = await client.request('exportCardsStage', {
        ids: [id],
        source: route,
        targetLibraryDir: phase,
      });
      assert.ok(staged.move);
      return await client.request('mergeIntoTargetLibrary', {
        sourceLibraryDir: phase,
        targetLibraryDir: target,
        libraryName: '直接导入',
        ...(blockCleanup ? { move: staged.move } : {}),
        ...(adoptParameters === undefined ? {} : { adoptParameters }),
      });
    } finally {
      await client.close();
    }
  }
  function verify(adopt, removed, pending) {
    inspect(source, db => {
      assert.equal(Boolean(db.getNode(id)), !removed);
      assert.equal(db.query("SELECT count(*) n FROM nodes WHERE title='留在来源'").get().n, 1);
      assert.equal(db.query("SELECT count(*) n FROM settings WHERE key GLOB 'movePending:*'").get().n, +pending);
    });
    inspect(target, db => {
      assert.equal(db.getSetting('localMarker'), target);
      assert.equal(db.getSetting('studySettings').readingPerDay, adopt ? 37 : 19);
      const cards = db
        .query(`SELECT d.overrides FROM nodes n JOIN review_cards r ON r.node_id=n.id
        LEFT JOIN deck_settings d ON d.folder_id=r.review_deck_id WHERE n.title='选中卡'`)
        .all();
      assert.equal(cards.length, 1);
      assert.equal(JSON.parse(cards[0].overrides)?.desiredRetention, adopt ? 0.94 : undefined);
      assert.equal(db.query("SELECT count(*) n FROM settings WHERE key GLOB 'moveReceipt:*'").get().n, +pending);
    });
  }
  return { source, target, transfer, verify };
}

for (const choice of [true, false, undefined]) {
  test('S03 直接复制选卡，参数选项 ' + choice, async t => {
    const { target, transfer, verify } = await setup(t, false);
    await assert.rejects(transfer('false'), /无效请求|invalid request/i);
    inspect(target, db => assert.equal(db.query("SELECT count(*) n FROM nodes WHERE title='选中卡'").get().n, 0));
    await transfer(choice);
    verify(choice, false, false);
  });

  test('S03 选卡移动清理失败后，参数选项 ' + choice + ' 不能被替换', async t => {
    const { source, transfer, verify } = await setup(t, true);
    await assert.rejects(transfer(choice), /s03-postpone/);
    inspect(source, db => db.db.exec('DROP TRIGGER postpone'));
    verify(choice, false, true);
    for (const other of [true, false, undefined].filter(value => value !== choice)) {
      await assert.rejects(transfer(other), /核验范围|checks have changed/i);
      verify(choice, false, true);
    }
    assert.equal((await transfer(choice)).removed, 1);
    verify(choice, true, false);
  });
}
