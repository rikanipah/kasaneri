/** 达到评分条数门槛但截断后缺少初学记录，整批无候选时无需确认重排。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const { DatabaseClient, Repository, StudyService } = require('../dist/storage-test.cjs');

test('层级优化全部训练失败时直接完成，重启保留原因并允许从头重试', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fsrs-empty-draft-'));
  let client;
  t.after(async () => {
    await client?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const db = new Repository(dir);
  try {
    const study = await StudyService.create(db);
    const config = study.config();
    await study.saveConfig({
      ...config,
      settings: {
        ...config.settings,
        fsrsVersion: 'FSRS-6',
        fsrsWeights: [],
        rescheduleOnChange: true,
        dayStartHour: 4,
        ignoreRevlogsBefore: '2026-01-02',
      },
    });
    const folder = db.create({ kind: 'folder', title: '目录' }).node;
    const parent = db.zones.createContainer('review', 'Parent', null);
    const child = db.zones.createContainer('review', 'Child', parent);
    const card = db.create({ kind: 'cloze', parentId: folder.id, title: 'Q', content: 'Q', answer: 'A' }).node;
    study.register(card.id);
    db.zones.moveCards('review', [card.id], child);
    const write = db.query(
      "INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,3,'fixture',?,'null','{}')",
    );
    for (let i = 0; i <= 59; i++) {
      write.run('log:' + i, card.id, new Date(2026, 0, i + 1, 4).getTime(), JSON.stringify({ state: i ? 2 : 0 }));
    }
  } finally {
    db.close();
  }
  async function open() {
    client = new DatabaseClient(
      new Worker(resolve('dist/worker.cjs'), { workerData: { libraryDir: dir, locale: 'en' } }),
      () => {},
    );
    await client.ready;
  }
  const call = (action, state) =>
    client.request('optimizeBatchDraft', action === 'status' ? { action } : { action, token: state.token });

  await open();
  const list = await client.request('optimizeDeckList');
  assert.deepEqual(list.map(row => row.count), [59, 59, 59]);
  let state = await call('start', await call('status'));
  for (const row of list) {
    assert.equal(state.phase, 'running');
    state = await call('step', state);
    const result = state.results.at(-1);
    assert.equal(result.folderId, row.folderId);
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /No training reviews are available/);
  }
  assert.equal(state.phase, 'done');
  assert.equal(state.results.length, list.length);
  await assert.rejects(call('preview', state));
  await client.close();
  client = undefined;
  await open();
  assert.deepEqual(await call('status'), state);
  assert.deepEqual((await client.request('configGet')).settings.fsrsWeights, []);
  const retry = await call('start', state);
  assert.equal(retry.phase, 'running');
  assert.deepEqual(retry.results, []);
  await assert.rejects(call('step', state));
  assert.equal((await call('step', retry)).results[0].status, 'failed');
});
