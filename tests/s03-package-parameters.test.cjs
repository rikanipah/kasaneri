const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const {
  StudyService,
  openLibraryV48,
  exportLibraryPackage,
  importLibraryAsNew,
  resolveLibraryPaths,
} = require('../dist/storage-test.cjs');

function schedule(db) {
  const rows = {};
  for (const table of [
    'review_cards',
    'reading_state',
    'review_log',
    'reading_log',
    'study_operations',
    'memory_events',
  ]) {
    rows[table] = db
      .query('SELECT * FROM ' + table)
      .all()
      .map(row => JSON.stringify(row))
      .sort();
    assert.ok(rows[table].length, table);
  }
  assert.equal(rows.review_log.length, 2);
  assert.equal(rows.reading_log.length, 1);
  return rows;
}

for (const [label, globalParams, deckParams] of [
  ['完整参数', true, true],
  ['仅部分全局参数', true, false],
  ['仅牌组参数', false, true],
  ['无参数', false, false],
]) {
  test('V48 新库导入' + label + '，采用与跳过均保留原排程和历史', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kn-s03-package-'));
    const source = join(root, 'source'),
      pkgFile = join(root, 'sample.kasaneri');
    const stateDir = join(root, 'state'),
      dataDir = join(root, 'data');
    let db,
      study,
      now = Date.now() + 120000;
    function close() {
      db?.close();
      db = null;
    }
    async function open(dir) {
      db = (await openLibraryV48(dir, join(root, 'backup'), now)).repository;
      assert.equal(db.query('PRAGMA user_version').get().user_version, 48);
      study = await StudyService.create(db, () => now);
    }
    try {
      await open(source);
      const cfg = study.config(),
        fallback = cfg.settings.desiredRetention;
      assert.ok(![0.93, 0.82].includes(fallback));
      await study.saveConfig({
        settings: {
          ...cfg.settings,
          desiredRetention: 0.93,
          enableShortTerm: false,
          reviewFuzz: false,
          newCardWaitDays: 0,
          rescheduleOnChange: true,
        },
        shortcuts: cfg.shortcuts,
      });
      const parentId = db.create({ kind: 'folder', title: '内容' }).node.id;
      const deck = db.zones.createContainer('review', '覆盖');
      const child = db.zones.createContainer('review', '继承', deck);
      await study.hierarchyChanged();
      await study.saveDeckConfig({ folderId: deck, overrides: { desiredRetention: 0.82 } });
      function add(title, kind = 'cloze') {
        const id = db.create({ parentId, kind, title, content: '正文', answer: kind === 'cloze' ? '答案' : '' }).node
          .id;
        study.register(id);
        if (kind === 'cloze') study.setEnabled(id, true);
        return id;
      }
      const a = add('全局'),
        b = add('牌组'),
        todo = add('待办', 'topic');
      db.zones.moveCards('review', [b], child);
      function grade(id, mode, result) {
        study.start(null, mode);
        const { item, sessionId } = study.focus(id, mode);
        assert.equal(item.id, id);
        study.grade({ sessionId, token: item.token, revision: item.revision, ...result });
        study.stop(mode);
        now += 1000;
      }
      grade(a, 'cards', { rating: 4 });
      grade(b, 'cards', { rating: 4 });
      grade(todo, 'reading', { action: 'read' });
      const original = schedule(db);
      // 模拟早期包缺少一部分配置，保留评分时写入的原始快照。
      if (!globalParams) db.query("DELETE FROM settings WHERE key='studySettings'").run();
      else if (!deckParams) db.setSetting('studySettings', { desiredRetention: 0.93 });
      if (!deckParams) db.query('DELETE FROM deck_settings').run();
      close();
      await exportLibraryPackage(source, '示例', pkgFile);
      for (const adopt of [true, false]) {
        const { created } = await importLibraryAsNew(stateDir, dataDir, pkgFile, undefined, adopt);
        const { libraryDir } = resolveLibraryPaths(dataDir, created);
        await open(libraryDir);
        const expected = adopt && globalParams ? 0.93 : fallback;
        const override = adopt && deckParams ? 0.82 : expected;
        const context = adopt ? '采用' : '跳过';
        assert.equal(study.config().settings.desiredRetention, expected, context + '全局配置');
        assert.equal(study.cardInfo({ id: a }).settings.desiredRetention, expected, context + '默认卡');
        assert.equal(study.cardInfo({ id: b }).settings.desiredRetention, override, context + '继承卡');
        assert.deepEqual(schedule(db), original, context + '不得重排或改变历史');
        close();
      }
    } finally {
      close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
