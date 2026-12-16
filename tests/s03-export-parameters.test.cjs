const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  openLibraryV48,
  StudyService,
  DEFAULT_SETTINGS,
  SYNC_SETTING_KEYS,
  exportLibraryPackage,
  extractLibraryPackage,
  exportSelectedCardsToDirectory,
} = require('../dist/storage-test.cjs');

const keys = [...SYNC_SETTING_KEYS, 'showHardRating', 'showEasyRating', 'buryNew', 'buryReview', 'buryLearning'];

// 先读压缩包内的原始数据库，避免初始化或迁移时补齐的默认值掩盖参数泄漏。
function inspect(dir) {
  const db = new DatabaseSync(join(dir, 'library.sqlite'), { readOnly: true });
  try {
    db.prepare('ATTACH DATABASE ? AS hist').run(join(dir, 'history.sqlite'));
    db.exec('PRAGMA query_only=ON');
    const rows = sql => db.prepare(sql).all();
    return {
      settings: JSON.parse(db.prepare("SELECT value FROM settings WHERE key='studySettings'").get()?.value ?? '{}'),
      decks: rows('SELECT folder_id,overrides FROM deck_settings ORDER BY folder_id'),
      meta: rows('SELECT * FROM settings_meta ORDER BY key'),
      conflicts: rows("SELECT * FROM settings WHERE key GLOB 'settingsSyncConflict:*' ORDER BY key"),
      cards: rows("SELECT id,title FROM nodes WHERE kind<>'folder' ORDER BY id"),
      reviews: rows('SELECT node_id,due_at,state,review_deck_id,revision FROM review_cards ORDER BY node_id'),
      reading: rows('SELECT node_id,due_at,interval_ms,reps FROM reading_state ORDER BY node_id'),
      reviewLog: rows('SELECT * FROM hist.review_log ORDER BY event_id'),
      readingLog: rows('SELECT * FROM hist.reading_log ORDER BY event_id'),
    };
  } finally {
    db.close();
  }
}

for (const selected of [false, true]) {
  test('V48 ' + (selected ? '选卡' : '整库') + ' .kasaneri 导出参数选择不改变排程和历史', async t => {
    const root = mkdtempSync(join(tmpdir(), 'kn-s03-export-'));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const source = join(root, 'source'),
      target = selected ? join(root, 'stage') : source;
    let now = Date.now() + 120000;
    const open = async dir => (await openLibraryV48(dir, join(root, 'backup'), now)).repository;
    const db = await open(source);
    let a, b, todo, other, unrelated, original;
    try {
      assert.equal(db.query('PRAGMA user_version').get().user_version, 48);
      const study = await StudyService.create(db, () => now);
      const cfg = study.config();
      await study.saveConfig({
        settings: {
          ...cfg.settings,
          desiredRetention: 0.93,
          readingPerDay: 35,
          maximumInterval: 1234,
          fsrsVersion: 'FSRS-6',
          fsrsWeights: [
            0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629,
            1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
          ],
          showHardRating: true,
          reviewFuzz: false,
          enableShortTerm: false,
          rescheduleOnChange: true,
        },
        shortcuts: cfg.shortcuts,
      });
      const parent = db.create({ kind: 'folder', title: '课程' }).node.id;
      const deck = db.zones.createContainer('review', '父牌组');
      const child = db.zones.createContainer('review', '子牌组', deck);
      unrelated = db.zones.createContainer('review', '无关牌组');
      await study.hierarchyChanged();
      await study.saveDeckConfig({ folderId: deck, overrides: { desiredRetention: 0.82 } });
      await study.saveDeckConfig({ folderId: unrelated, overrides: { desiredRetention: 0.76 } });
      function add(title, kind = 'cloze') {
        const id = db.create({ parentId: parent, kind, title, content: '正文', answer: kind === 'cloze' ? '答案' : '' })
          .node.id;
        study.register(id);
        if (kind === 'cloze') study.setEnabled(id, true);
        return id;
      }
      a = add('全局');
      b = add('继承');
      todo = add('待办', 'topic');
      other = add('未选');
      db.zones.moveCards('review', [b], child);
      db.zones.moveCards('review', [other], unrelated);
      for (const id of [a, b, todo, other]) {
        const mode = id === todo ? 'reading' : 'cards';
        study.start(null, mode);
        const { item, sessionId } = study.focus(id, mode);
        assert.equal(item.id, id);
        study.grade({
          sessionId,
          revision: item.revision,
          token: item.token,
          ...(id === todo ? { action: 'read' } : { rating: 4 }),
        });
        study.stop(mode);
        now += 1000;
      }
      db.setSetting('settingsSyncConflict:desiredRetention', { marker: 'source' });
      original = inspect(source);
      assert.ok(original.meta.length && original.conflicts.length);
      assert.equal(original.decks.length, 2);
      assert.equal(original.reviewLog.length, 3);
      assert.equal(original.readingLog.length, 1);
      if (selected) assert.equal(exportSelectedCardsToDirectory(db, [a, b, todo], target, null).cards, 3);
    } finally {
      db.close();
    }
    const staged = inspect(target);
    for (const include of [true, false]) {
      const file = join(root, String(include) + '.kasaneri');
      await exportLibraryPackage(target, '课程', file, undefined, include);
      const unpacked = await extractLibraryPackage(file);
      try {
        const pkg = inspect(unpacked.libraryDir);
        for (const key of keys) {
          if (include) assert.deepEqual(pkg.settings[key], original.settings[key], key);
          else assert.equal(Object.hasOwn(pkg.settings, key), false, key);
        }
        assert.deepEqual(
          pkg.decks,
          include ? original.decks.filter(row => !selected || row.folder_id !== unrelated) : [],
        );
        for (const k of ['meta', 'conflicts']) assert.deepEqual(pkg[k], include && !selected ? original[k] : [], k);
        for (const k of ['cards', 'reviews', 'reading', 'reviewLog', 'readingLog'])
          assert.deepEqual(
            pkg[k],
            original[k].filter(row => !selected || (row.node_id ?? row.id) !== other),
            k,
          );
        const restored = await open(unpacked.libraryDir);
        try {
          const service = await StudyService.create(restored, () => now);
          assert.equal(
            service.cardInfo({ id: a }).settings.desiredRetention,
            include ? 0.93 : DEFAULT_SETTINGS.desiredRetention,
          );
          assert.equal(
            service.cardInfo({ id: b }).settings.desiredRetention,
            include ? 0.82 : DEFAULT_SETTINGS.desiredRetention,
          );
          assert.equal(service.config().settings.readingPerDay, include ? 35 : DEFAULT_SETTINGS.readingPerDay);
        } finally {
          restored.close();
        }
      } finally {
        await unpacked.cleanup();
      }
      assert.deepEqual(inspect(target), staged);
      assert.deepEqual(inspect(source), original);
    }
  });
}
