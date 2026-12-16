'use strict';
const { Worker, isMainThread, workerData } = require('node:worker_threads');
const path = require('node:path');
if (!isMainThread) {
  // 只计数，绑定的训练、比较、SQLite 读写与消息派发均走真实 Worker。
  const Module = require('node:module');
  const create = Module.createRequire;
  Module.createRequire = file => {
    const load = create(file);
    return new Proxy(load, {
      apply(target, self, args) {
        const native = Reflect.apply(target, self, args);
        if (args[0] !== '@open-spaced-repetition/binding') return native;
        return {
          ...native,
          computeParameters(...input) {
            Atomics.add(workerData.trained, 0, 1);
            return native.computeParameters(...input);
          },
        };
      },
    });
  };
  require('../dist/worker.cjs');
} else {
  const assert = require('node:assert/strict');
  const { test } = require('node:test');
  const fs = require('node:fs');
  const os = require('node:os');
  const { Repository, StudyService, DatabaseClient } = require('../dist/storage-test.cjs');

  async function fixture(libraryDir) {
    const db = new Repository(libraryDir);
    try {
      const parentId = db.ensureDefaultFolder();
      const a = db.zones.createContainer('review', 'A');
      const c = db.zones.createContainer('review', 'C', a);
      const b = db.zones.createContainer('review', 'B');
      const other = db.zones.createContainer('review', 'Other');
      const tail = db.zones.createContainer('review', 'Tail');
      const s = await StudyService.create(db);
      const { settings, shortcuts } = s.config();
      await s.saveConfig({ settings: { ...settings, rescheduleOnChange: false, fsrsVersion: 'FSRS-6', fsrsWeights: [] }, shortcuts });
      const decks = [a, c, b, other, tail];
      // 固定各组自己的比较基线，排除祖先拟合改善所产生的继承变化。
      for (const folderId of decks)
        await s.saveDeckConfig({ folderId, overrides: { fsrsVersion: 'FSRS-6', fsrsWeights: [] } });
      const log = db.query(`INSERT INTO review_log
        (event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
        VALUES(?,?,?,?,'fixture',?,'{}','{}')`);
      db.transaction(() => {
        for (let i = 0; i < decks.length * 5; i++) {
          const id = db.create({ parentId, kind: 'cloze', title: 'Q' + i, content: 'Q', answer: 'A' }).node.id;
          s.register(id);
          s.setEnabled(id, true);
          db.zones.moveCards('review', [id], decks[Math.floor(i / 5)]);
          for (let j = 0; j < 11; j++)
            log.run(i + '-' + j, id, Date.UTC(2025, 0, 2 + j * j, 12, i), j ? 1 + (i + j) % 4 : 3, JSON.stringify({ state: j ? 2 : 1 }));
        }
      });
      return { a, c, b, other, tail };
    } finally {
      db.close();
    }
  }

  async function withWorker(libraryDir, run) {
    const trained = new Int32Array(new SharedArrayBuffer(4));
    const client = new DatabaseClient(new Worker(__filename, {
      workerData: { libraryDir, trashDir: libraryDir + '-trash', locale: 'en', trained },
    }), () => {});
    try {
      await client.ready;
      const batch = (action, token) => client.request('optimizeBatch', action === 'status' ? { action } : { action, token });
      await run(batch, () => Atomics.load(trained, 0));
    } finally {
      await client.close();
    }
  }

  test('层级优化重启后只复用未受影响的已完成组，受影响组按最新树序逐一重训', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-resume-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const base = path.join(root, 'source');
    const { a, c, b, other, tail } = await fixture(base);
    let paused;
    await withWorker(base, async (batch, calls) => {
      let state = await batch('start', (await batch('status')).token);
      assert.equal(state.total, 6);
      while (state.results.length < state.total - 1) state = await batch('step', state.token);
      assert.equal(calls(), 5);
      assert.deepEqual(state.results.map(row => row.folderId), [null, a, c, b, other]);
      assert.ok(state.results.every(row => row.status !== 'failed'), JSON.stringify(state.results));
      assert.equal(state.phase, 'running');
      paused = state;
    });

    for (const [mode, expected] of [
      ['move', [a, b, tail]],
      ['rating', [null, a, c, tail]],
      ['added', [null, a, c, tail]],
      ['undone', [null, a, c, tail]],
      ['short-term', [c, tail]],
      ['model', [c, tail]],
      ['title', [tail]],
    ]) await t.test(mode, async () => {
      const dir = path.join(root, mode);
      fs.cpSync(base, dir, { recursive: true });
      const db = new Repository(dir);
      try {
        if (mode === 'move') db.zones.moveContainer('review', c, b);
        if (mode === 'added')
          assert.equal(db.query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) SELECT 'extra',node_id,reviewed_at+86400000,2,algorithm_version,before_state,after_state,details FROM review_log WHERE event_id='5-10'").run().changes, 1);
        if (mode === 'undone')
          assert.equal(db.query("UPDATE review_log SET undone_at=reviewed_at+1000 WHERE event_id='5-1'").run().changes, 1);
        if (mode === 'rating')
          assert.equal(db.query("UPDATE review_log SET rating=1 WHERE event_id='5-1' AND rating=3").run().changes, 1);
        if (mode === 'title')
          assert.equal(db.query("UPDATE review_decks SET title='Renamed' WHERE id=?").run(c).changes, 1);
        if (mode === 'short-term') {
          const s = await StudyService.create(db), deck = s.deckConfig(c);
          await s.saveDeckConfig({ folderId: c, overrides: { ...deck.overrides, enableShortTerm: !deck.effective.enableShortTerm } });
        }
        if (mode === 'model') {
          const s = await StudyService.create(db);
          await s.saveDeckConfig({ folderId: c, overrides: { fsrsVersion: 'FSRS-7', fsrsWeights: [] } });
        }
      } finally {
        db.close();
      }
      await withWorker(dir, async (batch, calls) => {
        const status = await batch('status');
        assert.equal(status.token, paused.token);
        let state = await batch('resume', status.token);
        assert.equal(calls(), 0);
        const order = mode === 'move' ? [null, a, b, c, other, tail] : [null, a, c, b, other, tail];
        assert.deepEqual(state.results.map(x => x.folderId), order.slice(0, order.indexOf(expected[0])));
        if (mode === 'title') assert.equal(state.results.find(x => x.folderId === c).title, 'Renamed');
        const retrained = [];
        while (state.phase === 'running') {
          const before = calls(), index = state.results.length;
          state = await batch('step', state.token);
          assert.equal(state.results.length, index + 1);
          const row = state.results[index];
          assert.equal(row.folderId, order[index]);
          assert.notEqual(row.status, 'failed', row.reason);
          if (expected.includes(row.folderId)) {
            assert.equal(calls(), before + 1);
            retrained.push(row.folderId);
          } else {
            assert.equal(calls(), before);
            assert.equal(state.saved, undefined);
            assert.deepEqual(row, paused.results.find(old => old.folderId === row.folderId));
          }
        }
        assert.equal(state.phase, 'done');
        assert.deepEqual(retrained, expected);
        assert.deepEqual(state.results.map(row => row.folderId), order);
      });
    });
  });
}
