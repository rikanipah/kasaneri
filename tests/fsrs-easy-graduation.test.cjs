const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

for (const [label, cap, weight, expected] of [
  ['分钟步', 365, null, 2],
  ['最大间隔约束', 1, null, 1],
  ['同稳定度时按 Good 假设毕业日计算', 365, 4, 5],
]) {
  test('FSRS-6 初学 Again 后 Easy 毕业预览与提交一致 · ' + label, async () => {
    const root = mkdtempSync(join(tmpdir(), 'kn-easy-'));
    let db;
    try {
      let now = new Date(Date.UTC(2026, 0, 1, 12)).getTime();
      db = (await openLibraryV48(join(root, 'library'), join(root, 'backup'), now)).repository;
      const service = await StudyService.create(db, () => now);
      const config = service.config();
      const fsrsWeights = [0.212,1.2931,2.3065,8.2956,6.4133,0.8334,3.0194,0.001,1.8722,0.1666,
        0.796,1.4835,0.0614,0.2629,1.6483,0.6014,1.8729,0.5425,0.0912,0.0658,0.1542];
      if (weight) {
        fsrsWeights[0] = weight;
        fsrsWeights[17] = fsrsWeights[18] = 0;
      }
      await service.saveConfig({ ...config, settings: {
        ...config.settings, fsrsVersion: 'FSRS-6', fsrsWeights, desiredRetention: 0.9,
        dayStartHour: 4, maximumInterval: cap, enableShortTerm: true, learningSteps: ['1m','10m'],
        learningStepFuzz: false, reviewFuzz: false, loadBalance: false, easyDays: [1,1,1,1,1,1,1],
      } });
      const parentId = db.create({ kind: 'folder', title: 'FSRS' }).node.id;
      await service.hierarchyChanged();
      const id = db.create({ kind: 'cloze', title: 'Q', content: 'Q', answer: 'A', parentId }).node.id;
      service.register(id);
      service.setEnabled(id, true);
      const grade = rating => {
        const { sessionId, item } = service.startDeck(parentId, 'cards');
        assert.equal(item.id, id);
        service.grade({ sessionId, token: item.token, revision: item.revision, rating });
        service.stop('cards');
        return Object.fromEntries(item.preview.map(p => [p.rating, p]));
      };
      grade(1);
      now += 60000;
      const preview = grade(4);
      const row = db.query('SELECT stage,due_at,state FROM review_cards WHERE node_id=?').get(id);
      const state = JSON.parse(row.state);
      assert.equal(preview[3].dueAt - now, 600000);
      assert.deepEqual([preview[4].days, state.finalIntervalDays], [expected, expected]);
      assert.equal(row.stage, 2);
      assert.equal(row.due_at, new Date(Date.UTC(2026, 0, 1 + expected, 4)).getTime());
      assert.equal(state.algorithmRoundedDays, weight || 1);
      assert.equal(state.reps, 2);
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}
