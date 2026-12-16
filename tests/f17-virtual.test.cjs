const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempDisposableSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, DEFAULT_SETTINGS, DeckProfiles } = require('../dist/storage-test.cjs');

function fixture(t) {
  const root = mkdtempDisposableSync(join(tmpdir(), 'kn-virtual-'));
  const db = new Repository(join(root.path, 'library'));
  t.after(() => { try { db.close(); } finally { root.remove(); } });
  const deck = (name, parent = null) => db.zones.createContainer('review', name, parent);
  const a = deck('Parent'), c = deck('Child', a), leaf = deck('Leaf', c);
  const skip = deck('Skipped', a), empty = deck('Empty', skip), peer = deck('Peer');
  const put = db.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,1)');
  put.run(c, JSON.stringify({ fsrsVersion: 'FSRS-6', fsrsWeights: Array(21).fill(6) }));
  put.run(skip, JSON.stringify({ desiredRetention: .81, maximumInterval: 540 }));
  const settings = { ...DEFAULT_SETTINGS, fsrsVersion: 'FSRS-6', fsrsWeights: Array(21).fill(1), desiredRetention: .9 };
  const before = db.query('SELECT total_changes() n').get().n;
  db.db.exec('PRAGMA query_only=ON');
  const unchanged = () => assert.equal(db.query('SELECT total_changes() n').get().n, before);
  return { db, a, c, leaf, skip, empty, peer, settings, unchanged };
}

test('整批拟覆盖先合并再继承，跳过组保留专属字段，空组与旁支按各自路径解析', t => {
  const { db, a, c, leaf, skip, empty, peer, settings, unchanged } = fixture(t);
  const parent = { folderId: a, overrides: { fsrsVersion: 'FSRS-7', fsrsWeights: Array(34).fill(7), desiredRetention: .93 } };
  const child = { folderId: c, overrides: null };
  const grand = { folderId: leaf, overrides: { enableShortTerm: false } };
  const live = new DeckProfiles(db, settings);
  const draft = new DeckProfiles(db, settings, [grand, child, parent]);
  const forward = new DeckProfiles(db, settings, [parent, child, grand]);
  for (const id of [a, c, leaf, skip, empty, peer]) assert.deepEqual(draft.configuration(id), forward.configuration(id));
  assert.equal(draft.configuration(c).overrides, null);
  assert.equal(draft.configuration(leaf).inheritedFrom, 'Parent');
  assert.equal(draft.resolve(leaf).enableShortTerm, false);
  for (const id of [a, c, leaf, skip, empty]) {
    assert.equal(draft.resolve(id).fsrsVersion, 'FSRS-7');
    assert.deepEqual(draft.resolve(id).fsrsWeights, parent.overrides.fsrsWeights);
    assert.equal(draft.resolve(id).desiredRetention, [skip,empty].includes(id) ? .81 : .93);
  }
  assert.equal(draft.resolve(empty).maximumInterval, 540);
  assert.deepEqual(draft.configuration(skip).overrides, live.configuration(skip).overrides);
  assert.deepEqual(draft.configuration(peer), live.configuration(peer));
  assert.deepEqual(live.resolve(c).fsrsWeights, Array(21).fill(6));
  parent.overrides.fsrsWeights[0] = 99;
  assert.equal(draft.resolve(leaf).fsrsWeights[0], 7);
  assert.deepEqual(new DeckProfiles(db, settings).all(), live.all());
  unchanged();
});

test('全局候选和父子组切模型不串用权重，空数组与旧单项调用兼容', t => {
  const { db, a, c, leaf, peer, settings, unchanged } = fixture(t);
  const global = { ...settings, fsrsVersion:'FSRS-7', fsrsWeights:Array(34).fill(9) };
  const parent = { folderId:a, overrides:{ fsrsVersion:'FSRS-6' } };
  const child = { folderId:c, overrides:{ fsrsVersion:'FSRS-7' } };
  const virtual = new DeckProfiles(db, global, [parent, child]);
  assert.deepEqual(virtual.resolve(peer).fsrsWeights, global.fsrsWeights);
  for (const id of [a,c,leaf]) assert.deepEqual(virtual.resolve(id).fsrsWeights, []);
  assert.equal(virtual.resolve(leaf).fsrsVersion,'FSRS-7');
  assert.deepEqual(new DeckProfiles(db, global, []).all(),new DeckProfiles(db, global).all());
  assert.deepEqual(new DeckProfiles(db, global, [parent]).all(),new DeckProfiles(db, global, parent).all());
  assert.throws(() => new DeckProfiles(db, global, [parent, parent]), /无效/);
  assert.throws(() => new DeckProfiles(db, global, [parent, { folderId:'missing',overrides:null }]), /不存在/);
  unchanged();
});
