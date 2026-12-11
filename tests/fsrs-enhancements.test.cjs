const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  Repository,
  StudyService,
  normalizeSettings,
  computeMinimumRecommendedRetention,
} = require('../dist/storage-test.cjs');

test('FSRS 增强：Easy Days、ignoreRevlogsBefore 校验、CMRR 测算与筛选牌组突击', async () => {
  // 1. easyDays 与 ignoreRevlogsBefore 设置归一化
  const normalized = normalizeSettings({
    easyDays: [1, 1, 1, 1, 1, 0.5, 0.0001],
    ignoreRevlogsBefore: '2026-01-01',
    learningSteps: [],
  });
  assert.deepEqual(normalized.easyDays, [1, 1, 1, 1, 1, 0.5, 0.0001]);
  assert.equal(normalized.ignoreRevlogsBefore, '2026-01-01');
  assert.deepEqual(normalized.learningSteps, []);

  // 非法日期退回空串
  const badDate = normalizeSettings({ ignoreRevlogsBefore: 'not-a-date' });
  assert.equal(badDate.ignoreRevlogsBefore, '');

  // 2. CMRR（推荐最低留存率计算器）
  const cmrr = computeMinimumRecommendedRetention(null, { maximumInterval: 36500 });
  assert.ok(cmrr.recommendedRetention >= 0.7 && cmrr.recommendedRetention <= 0.97);
  assert.equal(cmrr.curve.length, 28);
  assert.ok(cmrr.minWorkloadIndex > 0 && Number.isFinite(cmrr.minWorkloadIndex));

  // 3. 筛选牌组 / 考前突击（按标签与错题临时抽卡，不改动原牌组）
  const root = mkdtempSync(join(tmpdir(), 'kn-fsrs-enh-'));
  let repo;
  try {
    repo = new Repository(join(root, 'lib'));
    const study = await StudyService.create(repo);
    const folder = repo.ensureDefaultFolder();
    const deckA = repo.zones.createContainer('review', '高数', null);

    const c1 = repo.create({ parentId: folder, kind: 'cloze', title: '重点卡1', content: 'Q1', answer: 'A1' }).node;
    const c2 = repo.create({ parentId: folder, kind: 'cloze', title: '普通卡2', content: 'Q2', answer: 'A2' }).node;
    study.register(c1.id);
    study.register(c2.id);
    study.setEnabled(c1.id, true);
    study.setEnabled(c2.id, true);
    repo.zones.moveCards('review', [c1.id, c2.id], deckA);
    study.setCardTag(c1.id, '考前必背', true);
    repo.query('UPDATE review_cards SET lapses=3 WHERE node_id=?').run(c1.id);

    const byTag = study.startFiltered({ tag: '考前必背', limit: 10 });
    assert.equal(byTag.item?.node?.id ?? byTag.item?.id, c1.id);
    assert.ok(byTag.sessionId);

    const byLapsed = study.startFiltered({ onlyLapsed: true, limit: 10 });
    assert.equal(byLapsed.item?.node?.id ?? byLapsed.item?.id, c1.id);

    // 验证筛选复习未改变卡片原属牌组
    const deckRow = repo.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(c1.id);
    assert.equal(deckRow.review_deck_id, deckA);
  } finally {
    try {
      repo?.close();
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});
