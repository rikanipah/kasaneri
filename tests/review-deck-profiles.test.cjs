// 配置读取不应为每个牌组探测卡片；树视图仍须保留真实的展开标记。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempDisposableSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { constants } = require('node:sqlite');
const { Repository, DeckProfiles, DEFAULT_SETTINGS, StudyService } = require('../dist/storage-test.cjs');

function fixture(t) {
  const root = mkdtempDisposableSync(join(tmpdir(), 'kasaneri-deck-profiles-'));
  let repo;
  t.after(() => {
    try { repo?.close(); } finally { root.remove(); }
  });
  repo = new Repository(join(root.path, 'library'), join(root.path, 'trash'));
  return repo;
}

function treeProjection(repo) {
  return repo.zones.listContainers('review').map(({ id, title, parentId }) => ({ id, title, parentId }));
}

test('profile discovery reads only the deck hierarchy, without probing nodes or membership', t => {
  const repo = fixture(t);
  const reads = new Set();
  repo.db.setAuthorizer((action, table) => {
    if (action === constants.SQLITE_READ) reads.add(table);
    return constants.SQLITE_OK;
  });
  let reviewed;
  try {
    reviewed = repo.reviewDecks();
  } finally {
    repo.db.setAuthorizer(null);
  }
  assert.deepEqual([...reads], ['review_decks']);
  assert.deepEqual(reviewed, treeProjection(repo));
  assert.deepEqual(reviewed.map(row => row.id), ['review-deck:default']);
});

test('profile rows match tree order, ordinary objects and inherited settings across live changes', t => {
  const repo = fixture(t);
  const put = repo.query(`INSERT INTO review_decks(id,parent_id,title,position,created_at,updated_at,deleted_at)
    VALUES(?,?,?,?,1,1,?)`);
  for (const [id, parent, title, order, deleted] of [
    ['b', null, 'Same', 4, null], ['A', null, 'Same', 4, null], ['a', null, 'z', 4, null],
    ['early', null, 'Ω', -2, null], ['child', 'A', '中层', 1, null],
    ['leaf', 'child', '叶', 0, null], ['peer', 'A', '中层', 1, null], ['gone', 'A', '已删', 0, 1],
  ]) {
    put.run('review-deck:' + id, parent && 'review-deck:' + parent, title, order, deleted);
  }
  const override = { newPerDay: 17, desiredRetention: 0.83 };
  repo.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)')
    .run('review-deck:A', JSON.stringify(override), 1);
  const rows = repo.reviewDecks();
  assert.deepEqual(rows, treeProjection(repo));
  assert.deepEqual(rows.map(row => row.id.slice('review-deck:'.length)),
    ['default', 'early', 'A', 'a', 'b', 'child', 'peer', 'leaf']);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row), ['id', 'title', 'parentId']);
    assert.equal(Object.getPrototypeOf(row), Object.prototype);
  }
  const reference = { folders: () => repo.folders(), reviewDecks: () => treeProjection(repo), directory: repo.directory };
  const before = new DeckProfiles(reference, DEFAULT_SETTINGS);
  const current = new DeckProfiles(repo, DEFAULT_SETTINGS);
  for (const row of rows) assert.deepEqual(current.configuration(row.id), before.configuration(row.id));
  const leaf = current.configuration('review-deck:leaf');
  assert.equal(leaf.path, 'Same / 中层 / 叶');
  assert.equal(leaf.inheritedFrom, 'Same');
  assert.equal(leaf.effective.desiredRetention, 0.83);
  assert.throws(() => current.configuration('review-deck:gone'));
  repo.zones.renameContainer('review', 'review-deck:A', '改名');
  repo.zones.moveContainer('review', 'review-deck:child', 'review-deck:b');
  assert.deepEqual(repo.reviewDecks(), treeProjection(repo));
  const changed = new DeckProfiles(repo, DEFAULT_SETTINGS);
  assert.equal(changed.configuration('review-deck:A').title, '改名');
  assert.equal(changed.resolve('review-deck:leaf').desiredRetention, changed.global.desiredRetention);
});

test('an empty deck stays visible to profiles while live card membership controls the tree flag', async t => {
  const repo = fixture(t);
  const folder = repo.create({ kind: 'folder', title: '资料' }).node;
  const parent = repo.zones.createContainer('review', '父');
  const deck = repo.zones.createContainer('review', '子', parent);
  const rows = repo.reviewDecks();
  const flag = id => repo.zones.listContainers('review').find(row => row.id === id).hasChildren;
  assert.equal(flag(parent), true);
  assert.equal(flag(deck), false);
  const service = await StudyService.create(repo);
  const card = repo.create({ kind: 'cloze', parentId: folder.id, title: '题', content: '问', answer: '答' }).node;
  service.register(card.id);
  repo.zones.moveCards('review', [card.id], deck);
  assert.equal(flag(deck), true);
  assert.deepEqual(repo.reviewDecks(), rows);
  repo.zones.moveCards('review', [card.id], 'review-deck:default');
  assert.equal(flag(deck), false);
  assert.deepEqual(repo.reviewDecks(), rows);
});
