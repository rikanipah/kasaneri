const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DefaultScheduler } = require('ts-fsrs');
const { migrateFSRS6Parameters } = require('ts-fsrs/models/fsrs-6');
const { openLibraryV48, StudyService, wrapFsrs6Scheduler } = require('../dist/storage-test.cjs');

for (const length of [17, 19]) {
  for (const tagged of [true, false]) {
    test('FSRS-6 ' + length + ' 项旧向量重开与计算，' + (tagged ? '有' : '无') + '模型标签', async () => {
      const root = mkdtempSync(join(tmpdir(), 'kn-legacy-fsrs-'));
      let db, study, now = Date.now() + 120000;
      async function reopen() {
        db?.close();
        db = (await openLibraryV48(join(root, 'library'), join(root, 'backup'), now)).repository;
        study = await StudyService.create(db, () => now);
      }
      function raw() {
        return [
          db.query("SELECT value FROM settings WHERE key='studySettings'").get().value,
          db.query('SELECT overrides FROM deck_settings').get().overrides,
        ];
      }
      function history() {
        return db.query('SELECT * FROM review_log ORDER BY reviewed_at,event_id').all();
      }
      try {
        await reopen();
        const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
        const deck = db.zones.createContainer('review', '旧设置');
        const child = db.zones.createContainer('review', '继承', deck);
        await study.hierarchyChanged();
        const defaults = await DefaultScheduler({ version: 'FSRS-6' });
        const cases = [];
        for (const local of [false, true]) {
          const id = db.create({ kind: 'cloze', title: '复习', parentId, content: '问题', answer: '答案' }).node.id;
          study.register(id);
          study.setEnabled(id, true);
          if (local) db.zones.moveCards('review', [id], child);
          const weights = Array.from(defaults.model.config.weights).slice(0, length);
          weights[2] = local ? 4.22 : 3.21;
          weights[4] = 4.3;
          weights[5] = 0.55;
          const profile = { fsrsWeights: weights };
          if (tagged) profile.fsrsVersion = 'FSRS-6';
          if (local) {
            db.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)')
              .run(deck, JSON.stringify(profile), now);
          } else {
            db.setSetting('studySettings', {
              ...profile, newPerDay: 20, reviewFuzz: false, loadBalance: false, enableShortTerm: false,
              desiredRetention: 0.9, maximumInterval: 3650, newCardWaitDays: 0,
            });
          }
          const migrated = migrateFSRS6Parameters(weights);
          assert.equal(migrated.length, 21);
          const scheduler = wrapFsrs6Scheduler(await DefaultScheduler({
            version: 'FSRS-6', weights: migrated, desiredRetention: 0.9, maximumInterval: 3650,
            enableFuzz: false, enableShortTerm: false, learningSteps: [], relearningSteps: [], allowModelOverride: false,
          }), migrated, 4);
          cases.push({ id, scheduler, weights });
        }
        const original = raw();
        await reopen();
        assert.deepEqual(raw(), original);
        for (const rating of [3, 2, 1, 4]) {
          let due = now;
          for (const { id, scheduler, weights } of cases) {
            const settings = study.cardInfo({ id }).settings;
            assert.equal(settings.fsrsVersion, 'FSRS-6');
            assert.deepEqual(settings.fsrsWeights, weights);
            const read = () => db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
            const card = JSON.parse(read().state);
            card.dueAt = new Date(card.dueAt);
            if (card.lastReviewAt) card.lastReviewAt = new Date(card.lastReviewAt);
            const expected = scheduler.review({ card, grade: rating, now: new Date(now) }).card;
            study.start(null, 'cards');
            const { sessionId, item } = study.focus(id, 'cards');
            assert.equal(item.id, id);
            study.grade({ sessionId, token: item.token, revision: item.revision, rating });
            study.stop('cards');
            const row = read(), actual = JSON.parse(row.state);
            const q = Math.fround;
            const quantize = (value, scale, low, high) =>
              Math.min(high, Math.max(low, q(Math.round(q(q(value) * scale)) / scale)));
            for (const key of ['state', 'stability', 'difficulty', 'scheduledDays', 'reps', 'lapses']) {
              const expectedValue =
                key === 'stability'
                  ? quantize(expected[key], 10000, q(0.001), 36500)
                  : key === 'difficulty'
                    ? quantize(expected[key], 1000, 1, 10)
                    : expected[key];
              assert.equal(actual[key], expectedValue, key);
            }
            assert.equal(row.algorithm_version, 'ts-fsrs/6.0.0:FSRS-6');
            assert.equal(row.due_at, Date.parse(actual.dueAt));
            assert.ok(row.due_at > now);
            due = Math.max(due, row.due_at);
          }
          now = due + 1000;
          const prior = history();
          assert.deepEqual(raw(), original);
          await reopen();
          assert.deepEqual(history(), prior);
          assert.deepEqual(raw(), original);
        }
        assert.equal(history().length, 8);
      } finally {
        db?.close();
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}
