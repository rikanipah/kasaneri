/** 牌组设置冲突按对象多候选裁决：令牌绑定本机与全部当前候选，一次收纳同牌组全部分支；过期令牌与超出祖先上限拒绝。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { join } = require('node:path');

const code = require('esbuild').buildSync({
  entryPoints: [join(__dirname, '../src/data/repositories/deck-settings-sync.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
const { DeckSettingsSync } = mod.exports;

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const versionId = s => hash([s.key, s.deviceId, s.updatedAt, s.valueHash]);
const hexId = n => n.toString(16).padStart(64, '0');
const KEY = 'deckOverrides:';
const META = 'deckSyncMeta:';
const DECK = 'review-deck:default';

/** 仅实现 DeckSettingsSync 用到的 SQL 与设置读写，不依赖构建产物和真实资料库。 */
function fakeDb(decks) {
  const settings = new Map();
  const deckSettings = new Map();
  const rows = new Map(Object.entries(decks).map(([id, title]) => [id, { id, title, parent_id: null }]));
  const db = {
    ascendingTodoPriority: true,
    settings,
    deckSettings,
    getSetting(key) {
      return settings.has(key) ? JSON.parse(settings.get(key)) : null;
    },
    setSetting(key, value) {
      settings.set(key, JSON.stringify(value));
    },
    localSettingsDeviceId(deviceId) {
      return deviceId || 'dev-local';
    },
    transaction(fn) {
      return fn();
    },
    query(sql) {
      return {
        all(...args) {
          if (sql.startsWith('SELECT key,value FROM settings WHERE key GLOB')) {
            const prefix = args[0].slice(0, -1);
            return [...settings]
              .filter(([key]) => key.startsWith(prefix))
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([key, value]) => ({ key, value }));
          }
          if (sql.includes('FROM review_decks d LEFT JOIN deck_settings s')) {
            return [...rows.values()]
              .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
              .map(row => {
                const setting = deckSettings.get(row.id);
                return {
                  id: row.id,
                  parent_id: row.parent_id,
                  title: row.title,
                  setting_id: setting ? row.id : null,
                  overrides: setting ? setting.overrides : null,
                };
              });
          }
          throw Error('unexpected all: ' + sql);
        },
        get(...args) {
          if (sql === 'SELECT overrides FROM deck_settings WHERE folder_id=?') {
            const row = deckSettings.get(args[0]);
            return row ? { overrides: row.overrides } : undefined;
          }
          if (sql.startsWith('SELECT 1 FROM review_decks WHERE id=?')) return rows.has(args[0]) ? { 1: 1 } : undefined;
          if (sql.startsWith('SELECT title FROM review_decks WHERE id=?')) {
            return rows.has(args[0]) ? { title: rows.get(args[0]).title } : undefined;
          }
          throw Error('unexpected get: ' + sql);
        },
        run(...args) {
          if (sql === 'DELETE FROM settings WHERE key=?') {
            settings.delete(args[0]);
            return { changes: 1 };
          }
          if (sql === 'DELETE FROM deck_settings WHERE folder_id=?') {
            deckSettings.delete(args[0]);
            return { changes: 1 };
          }
          if (sql.startsWith('INSERT INTO deck_settings')) {
            deckSettings.set(args[0], { overrides: args[1], updated_at: args[2] });
            return { changes: 1 };
          }
          throw Error('unexpected run: ' + sql);
        },
      };
    },
  };
  return db;
}

function localSave(db, deck, value, at = 1) {
  db.deckSettings.set(deck, { overrides: JSON.stringify(value), updated_at: at });
}

function snapshot(deck, value, updatedAt, deviceId, ancestors = []) {
  return { key: KEY + deck, value, updatedAt, deviceId, valueHash: hash(value), ancestors };
}

function pendingRows(db, prefix = 'deckSyncConflict:') {
  return [...db.settings.keys()].filter(key => key.startsWith(prefix));
}

function twoCandidates(deck = DECK) {
  const db = fakeDb({ [deck]: '默认牌组' });
  localSave(db, deck, { newPerDay: 11 });
  const sync = new DeckSettingsSync(db);
  const b = snapshot(deck, { desiredRetention: 0.82 }, 1000, 'B');
  const c = snapshot(deck, { desiredRetention: 0.86 }, 2000, 'C');
  assert.equal(sync.receive([b], '平板B').conflicts.length, 1);
  assert.equal(sync.receive([c], '手机C').conflicts.length, 1);
  return { db, sync, b, c };
}

test('单候选令牌沿用原格式，兼容旧窗口', () => {
  const db = fakeDb({ [DECK]: '默认牌组' });
  localSave(db, DECK, { newPerDay: 11 });
  const sync = new DeckSettingsSync(db);
  const b = snapshot(DECK, { desiredRetention: 0.82 }, 1000, 'B');
  sync.receive([b], '平板B');
  const [item] = sync.list();
  assert.equal(item.key, 'deckChoice:' + hash([item.local.key, versionId(item.local), versionId(b)]));
  const resolved = sync.resolve(item.key, 'remote', 5000, 'A');
  assert.deepEqual(resolved.value, { desiredRetention: 0.82 });
  assert.deepEqual(sync.list(), []);
});

test('多候选令牌逐个返回且绑定本机与全部当前候选，采用所选远端一次收纳同牌组全部分支', () => {
  const { db, sync, b, c } = twoCandidates();
  const list = sync.list();
  assert.equal(list.length, 2);
  assert.deepEqual(list.map(item => item.remote.value), [{ desiredRetention: 0.82 }, { desiredRetention: 0.86 }]);
  assert.deepEqual(list.map(item => item.peer), ['平板B', '手机C']);
  assert.equal(list[0].deckTitle, '默认牌组');
  for (const item of list) assert.match(item.key, /^deckChoice:[0-9a-f]{64}$/);
  assert.notEqual(list[0].key, list[1].key);
  assert.deepEqual(list[0].local, list[1].local);

  const target = list.find(item => item.remote.deviceId === 'B');
  const local = target.local;
  const at = Date.now() + 60000;
  const resolved = sync.resolve(target.key, 'remote', at, 'A');
  assert.deepEqual(resolved.value, { desiredRetention: 0.82 });
  assert.equal(resolved.updatedAt, at);
  assert.deepEqual(resolved.ancestors.slice().sort(), [versionId(local), versionId(b), versionId(c)].sort());
  assert.deepEqual(db.deckSettings.get(DECK), { overrides: JSON.stringify({ desiredRetention: 0.82 }), updated_at: at });
  assert.equal(db.getSetting(META + DECK).ancestors.length, 3);
  assert.deepEqual(sync.list(), []);
  assert.deepEqual(pendingRows(db), []);

  // 已收纳的候选再次到达不再产生冲突，重复接收保持幂等
  for (const [item, peer] of [
    [b, '平板B'],
    [c, '手机C'],
  ]) {
    const again = sync.receive([item], peer);
    assert.deepEqual(again.conflicts, []);
    assert.equal(again.applied.length, 0);
  }
  assert.deepEqual(sync.list(), []);
});

test('选择本机同样一次收纳全部候选并保留本机覆盖', () => {
  const { db, sync, b, c } = twoCandidates();
  const list = sync.list();
  const local = list[0].local;
  const resolved = sync.resolve(list[1].key, 'local', 6000, 'A');
  assert.deepEqual(resolved.value, { newPerDay: 11 });
  assert.deepEqual(resolved.ancestors.slice().sort(), [versionId(local), versionId(b), versionId(c)].sort());
  assert.deepEqual(db.deckSettings.get(DECK), { overrides: JSON.stringify({ newPerDay: 11 }), updated_at: 1 });
  assert.deepEqual(sync.list(), []);
  assert.deepEqual(pendingRows(db), []);
});

test('候选集变化或本机改动后旧令牌拒绝且不写入，新令牌可一次收纳', () => {
  const { db, sync } = twoCandidates();
  const stale = sync.list()[0].key;
  const d = snapshot(DECK, { desiredRetention: 0.88 }, 3000, 'D');
  assert.equal(sync.receive([d], '电脑D').conflicts.length, 1);
  for (const choice of ['remote', 'local']) {
    assert.throws(() => sync.resolve(stale, choice, 5000, 'A'), /设置冲突不存在或已解决/);
  }
  assert.deepEqual(db.deckSettings.get(DECK).overrides, JSON.stringify({ newPerDay: 11 }));
  assert.equal(sync.list().length, 3);

  const fresh = sync.list()[0].key;
  localSave(db, DECK, { newPerDay: 13 }, 2);
  for (const choice of ['remote', 'local']) {
    assert.throws(() => sync.resolve(fresh, choice, 6000, 'A'), /设置冲突不存在或已解决/);
  }
  assert.deepEqual(db.deckSettings.get(DECK).overrides, JSON.stringify({ newPerDay: 13 }));
  const current = sync.list();
  assert.equal(current.length, 3);
  assert.equal(current[0].local.value.newPerDay, 13);

  const resolved = sync.resolve(current[0].key, 'remote', 7000, 'A');
  assert.deepEqual(resolved.value, current[0].remote.value);
  assert.equal(resolved.ancestors.length, 5);
  assert.deepEqual(sync.list(), []);
  assert.deepEqual(pendingRows(db), []);
});

test('裁决只收纳本牌组全部候选，其他牌组冲突保持原样', () => {
  const other = 'review-deck:other';
  const db = fakeDb({ [DECK]: '默认牌组', [other]: '其他牌组' });
  localSave(db, DECK, { newPerDay: 11 });
  localSave(db, other, { newPerDay: 5 });
  const sync = new DeckSettingsSync(db);
  const b1 = snapshot(DECK, { desiredRetention: 0.82 }, 1000, 'B');
  const c1 = snapshot(DECK, { desiredRetention: 0.86 }, 2000, 'C');
  const b2 = snapshot(other, { desiredRetention: 0.8 }, 1000, 'B');
  sync.receive([b1, b2], '平板B');
  sync.receive([c1], '手机C');
  assert.equal(sync.list().length, 3);
  const target = sync.list().find(item => item.local.key === KEY + DECK && item.remote.deviceId === 'B');
  const at = Date.now() + 60000;
  sync.resolve(target.key, 'remote', at, 'A');

  assert.deepEqual(db.deckSettings.get(DECK), { overrides: JSON.stringify({ desiredRetention: 0.82 }), updated_at: at });
  assert.deepEqual(db.deckSettings.get(other), { overrides: JSON.stringify({ newPerDay: 5 }), updated_at: 1 });
  const rest = sync.list();
  assert.equal(rest.length, 1);
  assert.equal(rest[0].local.key, KEY + other);
  assert.equal(rest[0].remote.deviceId, 'B');
  assert.equal(rest[0].deckTitle, '其他牌组');
  assert.equal(pendingRows(db).length, 1);
});

test('receive 直接返回的令牌同样绑定本机与全部当前候选，多分支不漏候选', () => {
  const db = fakeDb({ [DECK]: '默认牌组' });
  localSave(db, DECK, { newPerDay: 11 });
  const sync = new DeckSettingsSync(db);
  const b = snapshot(DECK, { desiredRetention: 0.82 }, 1000, 'B');
  const c = snapshot(DECK, { desiredRetention: 0.86 }, 2000, 'C');
  const first = sync.receive([b], '平板B').conflicts[0];
  assert.match(first.key, /^deckChoice:[0-9a-f]{64}$/);
  const second = sync.receive([c], '手机C').conflicts[0];
  assert.match(second.key, /^deckChoice:[0-9a-f]{64}$/);
  const list = sync.list();
  assert.equal(list.length, 2);
  assert.equal(second.key, list.find(item => item.remote.deviceId === 'C').key);
  // 只有旧候选时返回的令牌在多分支后已过期，不能绕过新候选
  assert.throws(() => sync.resolve(first.key, 'remote', Date.now() + 60000, 'A'), /设置冲突不存在或已解决/);
  assert.equal(sync.list().length, 2);

  const at = Date.now() + 60000;
  const resolved = sync.resolve(second.key, 'remote', at, 'A');
  assert.deepEqual(resolved.value, { desiredRetention: 0.86 });
  assert.deepEqual(resolved.ancestors.slice().sort(), [versionId(list[0].local), versionId(b), versionId(c)].sort());
  assert.deepEqual(sync.list(), []);
  assert.deepEqual(pendingRows(db), []);
});

test('长期编辑满 32 代祖先时单分支仍可裁决，旧祖先按上限截断', () => {
  const deck = 'review-deck:old';
  const db = fakeDb({ [deck]: '老牌组' });
  localSave(db, deck, { newPerDay: 11 });
  const history = Array.from({ length: 32 }, (_, i) => hexId(i + 1));
  db.settings.set(
    META + deck,
    JSON.stringify({ key: KEY + deck, value: { newPerDay: 11 }, updatedAt: 1, deviceId: 'A', valueHash: hash({ newPerDay: 11 }), ancestors: history }),
  );
  const b = snapshot(deck, { desiredRetention: 0.82 }, 1000, 'B');
  const sync = new DeckSettingsSync(db);
  const [received] = sync.receive([b], '平板B').conflicts;
  const [item] = sync.list();
  assert.equal(item.local.ancestors.length, 32);
  assert.equal(received.key, item.key);
  const resolved = sync.resolve(item.key, 'remote', Date.now() + 60000, 'A');
  assert.equal(resolved.ancestors.length, 32);
  assert.deepEqual(resolved.ancestors.slice(0, 2), [versionId(item.local), versionId(b)]);
  assert.deepEqual(resolved.ancestors.slice(2), history.slice(0, 30));
  assert.deepEqual(sync.list(), []);
  assert.deepEqual(pendingRows(db), []);
});

test('本机加全部候选恰好 32 个必需版本可收纳，33 个拒绝且不改动数据', () => {
  const fitDeck = 'review-deck:fit';
  const overDeck = 'review-deck:over';
  const db = fakeDb({ [fitDeck]: '可收纳', [overDeck]: '超限' });
  localSave(db, fitDeck, { newPerDay: 11 });
  localSave(db, overDeck, { newPerDay: 12 });
  const sync = new DeckSettingsSync(db);
  const make = (deck, i) => snapshot(deck, { newPerDay: 100 + i }, 1000 + i, 'P' + i);
  const fit = Array.from({ length: 31 }, (_, i) => make(fitDeck, i));
  const over = Array.from({ length: 32 }, (_, i) => make(overDeck, i));
  for (const [i, item] of fit.entries()) assert.equal(sync.receive([item], 'P' + i).conflicts.length, 1);
  for (const [i, item] of over.entries()) assert.equal(sync.receive([item], 'P' + i).conflicts.length, 1);

  const overList = sync.list().filter(item => item.local.key === KEY + overDeck);
  assert.equal(overList.length, 32);
  for (const choice of ['remote', 'local']) {
    assert.throws(() => sync.resolve(overList[0].key, choice, Date.now() + 60000, 'A'), /分支过多/);
  }
  assert.deepEqual(db.deckSettings.get(overDeck), { overrides: JSON.stringify({ newPerDay: 12 }), updated_at: 1 });
  assert.equal(sync.list().filter(item => item.local.key === KEY + overDeck).length, 32);

  const fitList = sync.list().filter(item => item.local.key === KEY + fitDeck);
  assert.equal(fitList.length, 31);
  const target = fitList.find(item => item.remote.value.newPerDay === 105);
  const resolved = sync.resolve(target.key, 'remote', Date.now() + 60000, 'A');
  assert.deepEqual(resolved.value, { newPerDay: 105 });
  assert.equal(resolved.ancestors.length, 32);
  assert.deepEqual(
    resolved.ancestors.slice().sort(),
    [versionId(fitList[0].local), ...fit.map(versionId)].sort(),
  );
  assert.equal(sync.list().filter(item => item.local.key === KEY + fitDeck).length, 0);
  assert.equal(sync.list().filter(item => item.local.key === KEY + overDeck).length, 32);
});
