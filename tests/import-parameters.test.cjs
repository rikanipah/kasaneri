// 内存 SQLite 验证参数迁移边界，不触及真实库。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

function load(name) {
  const bundle = buildSync({
    entryPoints: [join(__dirname, '../src/data/transfer', name + '.ts')],
    platform: 'node', bundle: true, write: false,
  }).outputFiles[0].text;
  const compiled = { exports: {} };
  new Function('module', 'exports', 'require', bundle)(compiled, compiled.exports, require);
  return compiled.exports;
}

const { bindStudyWriter, adoptStudyParameters, copySelectedParameters, validateImportedDecks } = load('import-parameters');
const { applyAnkiParameters } = load('import-anki-parameters');

function fixture(t, source) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE review_decks(id TEXT PRIMARY KEY,parent_id TEXT,deleted_at INTEGER);
    CREATE TABLE deck_settings(folder_id TEXT PRIMARY KEY,overrides TEXT,updated_at INTEGER);
    CREATE TABLE review_cards(id INTEGER,due_at INTEGER,stage TEXT);
    INSERT INTO review_cards VALUES(9,1777777777,'review');
    INSERT INTO review_decks VALUES('a',NULL,NULL);
    INSERT INTO settings VALUES('diaryFolder','{"folderId":"local"}');
  `);
  if (source) db.exec(`
    INSERT INTO settings VALUES('studySettings','{"desiredRetention":0.92}');
    INSERT INTO settings VALUES('dailyLimitValuesV1','true');
    INSERT INTO deck_settings VALUES('a','{}',12),('b','{}',13),('c','{}',14);
    PRAGMA query_only=ON;
  `);
  const prepared = [];
  return {
    db, prepared,
    getSetting: key => JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null'),
    setSetting: (key, value) => db.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').run(key, JSON.stringify(value)),
    query(sql) { prepared.push(sql); return db.prepare(sql); },
  };
}

test('参数合并写入后若同步记录抛错，调用方事务可完整回滚', t => {
  const source = fixture(t, true);
  const target = fixture(t, false);
  target.setSetting('studySettings', { desiredRetention: 0.81 });
  validateImportedDecks(source.db);
  target.recordSyncedSettingChanges = () => {
    assert.equal(target.getSetting('studySettings').desiredRetention, 0.92);
    throw Error('记录失败');
  };
  target.db.exec('BEGIN');
  assert.throws(() => adoptStudyParameters(source.db, bindStudyWriter(target)), /记录失败/);
  target.db.exec('ROLLBACK');
  assert.deepEqual(target.getSetting('studySettings'), { desiredRetention: 0.81 });
  assert.deepEqual(source.getSetting('studySettings'), { desiredRetention: 0.92 });
});

test('选卡只复制选中预设且各预编译一次，Anki 更新不改卡片或设备设置', t => {
  const source = fixture(t, true);
  const target = fixture(t, false);
  const cards = () => target.db.prepare('SELECT * FROM review_cards').all();
  const before = cards();
  copySelectedParameters(source, target, new Set(['a', 'b', 'missing']));
  assert.equal(source.prepared.length, 1);
  assert.equal(target.prepared.length, 1);
  assert.deepEqual(target.db.prepare('SELECT folder_id FROM deck_settings ORDER BY folder_id').all().map(r => r.folder_id), ['a', 'b']);
  assert.equal(target.getSetting('dailyLimitValuesV1'), true);
  assert.equal(target.getSetting('studySettings').desiredRetention, 0.92);
  applyAnkiParameters(target, 'a', undefined, 0.87, 101);
  const row = target.db.prepare("SELECT * FROM deck_settings WHERE folder_id='a'").get();
  assert.equal(JSON.parse(row.overrides).desiredRetention, 0.87);
  assert.equal(row.updated_at, 101);
  assert.deepEqual(cards(), before);
  assert.deepEqual(target.getSetting('diaryFolder'), { folderId: 'local' });
});

test('选卡参数第二条预设冲突时可回滚全局设置和第一条预设', t => {
  const source = fixture(t, true);
  const target = fixture(t, false);
  target.db.exec("INSERT INTO deck_settings VALUES('b','{}',100)");
  target.db.exec('BEGIN');
  assert.throws(() => copySelectedParameters(source, target, new Set(['a', 'b'])), /UNIQUE constraint failed/);
  assert.equal(target.getSetting('studySettings').desiredRetention, 0.92);
  assert.equal(target.db.prepare('SELECT count(*) AS n FROM deck_settings').get().n, 2);
  target.db.exec('ROLLBACK');
  assert.equal(target.getSetting('studySettings'), null);
  assert.equal(target.getSetting('dailyLimitValuesV1'), null);
  const rows = target.db.prepare('SELECT * FROM deck_settings').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].folder_id, 'b');
  assert.equal(rows[0].updated_at, 100);
});

test('参数合入和选卡导出均排除设备偏好和今日额度，整份配置不能绕过字段清单', t => {
  const source = fixture(t, false);
  const target = fixture(t, false);
  const local = { desiredRetention: 0.85, todayExtraNew: 7, trashRetentionDays: 30, fontFamily: 'Local' };
  const incoming = { desiredRetention: 0.93, todayExtraNew: 20, trashRetentionDays: 45, fontFamily: 'Remote' };
  source.setSetting('studySettings', incoming);
  source.db.exec('PRAGMA query_only=ON');
  target.setSetting('studySettings', local);
  const changes = [];
  target.recordSyncedSettingChanges = (old, next) => changes.push([old, next]);
  const apply = bindStudyWriter(target);
  apply({ todayExtraNew: 99 });
  assert.equal(changes.length, 0);
  adoptStudyParameters(source.db, apply);
  apply({ ...incoming, desiredRetention: 0.91 });
  assert.equal(changes.length, 2);
  for (const [i, [old, next]] of changes.entries()) {
    assert.equal(old.desiredRetention, i ? 0.93 : 0.85);
    assert.equal(next.desiredRetention, i ? 0.91 : 0.93);
    for (const key of ['todayExtraNew','trashRetentionDays','fontFamily']) assert.equal(next[key], local[key]);
  }
  assert.deepEqual(target.getSetting('studySettings'), changes[1][1]);
  const copy = fixture(t, false);
  copySelectedParameters(source, copy, new Set());
  assert.deepEqual(copy.getSetting('studySettings'), { desiredRetention: 0.93 });
});

test('合并全局稍后参数不覆盖本库文件夹，选卡也不携带无关文件夹设置', t => {
  const source = fixture(t, false);
  const target = fixture(t, false);
  const local = { localFolder: { threshold: 0 } };
  source.setSetting('studySettings', { laterThreshold: 6, laterAction: 'tag', laterFolders: { sourceFolder: { threshold: 3 } } });
  target.setSetting('studySettings', { laterFolders: local });
  target.recordSyncedSettingChanges = () => {};
  adoptStudyParameters(source.db, bindStudyWriter(target));
  const settings = target.getSetting('studySettings');
  assert.equal(settings.laterThreshold, 6);
  assert.equal(settings.laterAction, 'tag');
  assert.deepEqual(settings.laterFolders, local);
  copySelectedParameters(source, target, new Set());
  assert.deepEqual(target.getSetting('studySettings'), { laterThreshold: 6, laterAction: 'tag', laterFolders: {} });
});
