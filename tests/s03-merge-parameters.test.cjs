/** 普通合库在已有 V48 库上采用或保留参数，核对实际生效值和排程。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  Repository,
  StudyService,
  DatabaseClient,
  DEFAULT_SETTINGS,
  migrateNodePriorityV48,
} = require('../dist/storage-test.cjs');

const weights = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483,
  0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];
const local = {
  ...DEFAULT_SETTINGS,
  fsrsVersion: 'FSRS-6',
  fsrsWeights: [],
  desiredRetention: 0.86,
  readingPerDay: 47,
  newCardWaitDays: 3,
  reviewPerDay: 51,
  rescheduleOnChange: true,
  trashRetentionDays: 24,
};
const full = {
  ...local,
  desiredRetention: 0.92,
  readingPerDay: 64,
  newCardWaitDays: 6,
  reviewPerDay: 85,
  fsrsWeights: weights,
  trashRetentionDays: 18,
};
const partial = { newCardWaitDays: 2, desiredRetention: 0.91 };
const defaultDeck = 'review-deck:default';
const schedule = (db, title) =>
  db
    .query(`
  SELECT r.due_at,r.enabled,r.stage,r.reps,r.lapses,s.due_at AS todoDue,s.enabled AS todoEnabled
  FROM review_cards r JOIN nodes n ON n.id=r.node_id JOIN reading_state s ON s.node_id=n.id
  WHERE n.title=?`)
    .get(title);
const history = (db, title) =>
  db
    .query(`
  SELECT l.reviewed_at,l.rating FROM review_log l JOIN nodes n ON n.id=l.node_id
  WHERE n.title=? ORDER BY l.rowid`)
    .all(title);
const deck = (db, title) =>
  db
    .query(`
  SELECT r.review_deck_id AS id FROM review_cards r JOIN nodes n ON n.id=r.node_id WHERE n.title=?`)
    .get(title).id;

async function seed(dir, source, settings) {
  const original = new Repository(dir);
  try {
    original.setSetting('seedLibraryV2', true);
    migrateNodePriorityV48(original);
  } finally {
    original.close();
  }
  const db = new Repository(dir);
  try {
    assert.ok(db.ascendingTodoPriority);
    const folder = db.ensureDefaultFolder();
    const parent = db.zones.createContainer('review', '同名牌组');
    const child = db.zones.createContainer('review', '下级', parent);
    const service = await StudyService.create(db);
    const add = (title, deckId) => {
      const { id } = db.create({ parentId: folder, kind: 'cloze', title, content: title, answer: '答案' }).node;
      service.register(id, deckId);
      service.setEnabled(id, true);
      return id;
    };
    const title = source ? '来源默认卡' : '接收默认卡';
    const id = add(title, defaultDeck);
    const session = service.start(null, 'cards');
    const { item } = session.item?.id === id ? session : service.focus(id, 'cards');
    service.grade({ sessionId: session.sessionId, token: item.token, revision: item.revision, rating: 4 });
    service.stop('cards');
    add(source ? '来源下级卡' : '接收下级卡', child);
    if (settings) db.setSetting('studySettings', settings);
    else db.query("DELETE FROM settings WHERE key='studySettings'").run();
    db.setSetting('s03Local', source ? '来源' : '本地');
    if (!source || settings === full) {
      const write = db.query('INSERT OR REPLACE INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)');
      write.run(defaultDeck, JSON.stringify({ desiredRetention: source ? 0.96 : 0.88 }), Date.now());
      write.run(parent, JSON.stringify({ reviewPerDay: source ? 33 : 27 }), Date.now());
    }
    const logs = history(db, title);
    assert.equal(logs.length, 1);
    return { schedule: schedule(db, title), logs };
  } finally {
    db.close();
  }
}

for (const [label, settings] of [
  ['完整', full],
  ['部分', partial],
  ['无', null],
]) {
  for (const adopt of [true, false]) {
    test('S03 已有 V48 库合并' + label + '参数，' + (adopt ? '采用' : '跳过'), async t => {
      const root = mkdtempSync(join(tmpdir(), 's03-merge-'));
      t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
      const source = join(root, 'source'),
        target = join(root, 'target');
      const incoming = await seed(source, true, settings);
      const before = await seed(target, false, local);
      const expected = { ...local, ...(adopt ? settings : {}) };
      const hasDeck = adopt && settings === full;
      const client = new DatabaseClient(
        new Worker(join(__dirname, '../dist/worker.cjs'), {
          workerData: { libraryDir: target, trashDir: join(root, 'trash') },
        }),
        () => {},
      );
      try {
        await client.ready;
        const input = { sourceLibraryDir: source, libraryName: '课程', adoptParameters: adopt };
        await assert.rejects(client.request('mergeLibrary', { ...input, adoptParameters: 'false' }));
        const result = await client.request('mergeLibrary', input);
        assert.equal(result.cards, 2);
        const live = (await client.request('configGet')).settings;
        for (const key of [
          'readingPerDay',
          'newCardWaitDays',
          'reviewPerDay',
          'desiredRetention',
          'fsrsVersion',
          'fsrsWeights',
        ])
          assert.deepEqual(live[key], expected[key], key);
      } finally {
        await client.close();
      }
      const db = new Repository(target);
      try {
        assert.equal(db.getSetting('s03Local'), '本地');
        assert.equal(db.getSetting('studySettings').trashRetentionDays, local.trashRetentionDays);
        const study = await StudyService.create(db);
        const effective = title => study.deckConfig(deck(db, title)).effective;
        assert.equal(effective('接收默认卡').desiredRetention, 0.88);
        assert.equal(effective('接收下级卡').reviewPerDay, 27);
        assert.notEqual(deck(db, '来源默认卡'), defaultDeck);
        assert.equal(effective('来源默认卡').desiredRetention, hasDeck ? 0.96 : expected.desiredRetention);
        assert.equal(effective('来源下级卡').desiredRetention, expected.desiredRetention);
        assert.equal(effective('来源下级卡').reviewPerDay, hasDeck ? 33 : expected.reviewPerDay);
        assert.deepEqual(effective('来源下级卡').fsrsWeights, expected.fsrsWeights);
        for (const [title, original] of [
          ['接收默认卡', before],
          ['来源默认卡', incoming],
        ]) {
          assert.deepEqual(schedule(db, title), original.schedule);
          assert.deepEqual(history(db, title), original.logs);
        }
      } finally {
        db.close();
      }
    });
  }
}
