const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Repository, StudyService, CardCatalog } = require('../dist/storage-test.cjs');

test('P3 schema 39：review_cards 原生数值列由触发器实时同步、支持重置归零、旧库迁移回填且浏览筛选排序一致', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kasaneri-p3-'));
  let repo = new Repository(dir);
  try {
    assert.equal(repo.info().schemaVersion, 42);
    const study = await StudyService.create(repo);
    const folder = repo.create({ kind: 'folder', parentId: null, title: '物理' }).node;
    const card = repo.create({ kind: 'cloze', parentId: folder.id, title: '动量守恒', content: 'Q', answer: 'A' }).node;
    await study.hierarchyChanged();
    study.register(card.id);
    study.setEnabled(card.id, true);

    const session = study.startDeck('review-deck:default', 'cards');
    await study.grade({ sessionId: session.sessionId, token: session.item.token, revision: session.item.revision, rating: 4 });

    const row = repo.query('SELECT reps,lapses,scheduled_days,stability,difficulty,last_review_at,state FROM review_cards WHERE node_id=?').get(card.id);
    const parsed = JSON.parse(String(row.state));
    assert.equal(Number(row.reps), Number(parsed.reps));
    assert.equal(Number(row.lapses), Number(parsed.lapses));
    assert.equal(Number(row.scheduled_days), Number(parsed.scheduledDays));
    assert.ok(Number(row.last_review_at) === Date.parse(parsed.lastReviewAt), 'last_review_at 应与 state.lastReviewAt 毫秒一致');

    const catalog = new CardCatalog(repo);
    const hit = catalog.list({ query: 'prop:reps>=1', sort: 'reps', direction: 'desc', limit: 20, offset: 0 });
    assert.ok(hit.items.some(item => item.id === card.id && item.reps >= 1), '浏览筛选与排序应命中原生 reps 列');

    study.resetMemory(card.id);
    const resetRow = repo.query('SELECT reps,lapses,scheduled_days,stability,difficulty,last_review_at FROM review_cards WHERE node_id=?').get(card.id);
    assert.equal(Number(resetRow.reps), 0);
    assert.equal(resetRow.last_review_at, null);

    // 模拟从 schema 38 升级到 39 的回填
    const reviewedAt = '2026-12-05T10:20:30.456Z';
    repo.query('UPDATE review_cards SET state=? WHERE node_id=?').run(
      JSON.stringify({ reps: 7, lapses: 2, scheduledDays: 14, stability: 12.5, difficulty: 5.25, lastReviewAt: reviewedAt }),
      card.id,
    );
    repo.db.exec('DROP TRIGGER IF EXISTS review_cards_metrics_insert; DROP TRIGGER IF EXISTS review_cards_metrics_update; UPDATE review_cards SET reps=0,lapses=0,scheduled_days=0,stability=NULL,difficulty=NULL,last_review_at=NULL; PRAGMA user_version=38;');
    repo.close();

    repo = new Repository(dir);
    assert.equal(repo.info().schemaVersion, 42);
    const migrated = repo.query('SELECT reps,lapses,scheduled_days,stability,difficulty,last_review_at FROM review_cards WHERE node_id=?').get(card.id);
    assert.equal(Number(migrated.reps), 7);
    assert.equal(Number(migrated.lapses), 2);
    assert.equal(Number(migrated.scheduled_days), 14);
    assert.equal(Number(migrated.stability), 12.5);
    assert.equal(Number(migrated.difficulty), 5.25);
    assert.equal(Number(migrated.last_review_at), Date.parse(reviewedAt));
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
