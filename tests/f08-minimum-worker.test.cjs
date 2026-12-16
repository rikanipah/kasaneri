/** 实际数据库线程只读取目标组已生效的模型配置，非法 ID 不回退到全局。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { Worker } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const { DefaultScheduler } = require('ts-fsrs');
const { openLibraryV48, DatabaseClient, StudyService } = require('../dist/storage-test.cjs');

test('F08 最低建议留存率只取全局或目标组的生效配置，不更改参数、状态或排程', async () => {
  const root = mkdtempSync(join(tmpdir(), 'f08-min-worker-'));
  const libraryDir = join(root, 'library');
  let db, client, reader;
  try {
    db = (await openLibraryV48(libraryDir, join(root, 'backup'), Date.now())).repository;
    const parentId = db.create({ kind:'folder', title:'目录' }).node.id;
    const parent = db.zones.createContainer('review','父');
    const child = db.zones.createContainer('review','子',parent);
    const service = await StudyService.create(db);
    const settings = service.config();
    await service.saveConfig({ ...settings, settings:{ ...settings.settings, fsrsVersion:'FSRS-6', fsrsWeights:[], rescheduleOnChange:false } });
    const native = await DefaultScheduler({ version:'FSRS-7' });
    const weights = Array.from(native.model.config.weights);
    weights[2] *= 1.2;
    await service.saveDeckConfig({ folderId:parent, overrides:{fsrsVersion:'FSRS-7',fsrsWeights:weights} });
    const id = db.create({kind:'cloze',parentId,title:'检测',content:'问题',answer:'答案'}).node.id;
    service.register(id);
    service.setEnabled(id,true);
    db.zones.moveCards('review',[id],child);
    db.close();
    db = undefined;
    client = new DatabaseClient(new Worker(resolve('dist/worker.cjs'), {
      workerData:{ libraryDir, expectedSchema:48, locale:'zh-CN', trashDir:join(root,'trash') },
    }),()=>{});
    await client.ready;
    reader = new DatabaseSync(join(libraryDir,'library.sqlite'),{readOnly:true});
    const state = async () => [
      await client.request('configGet'),
      await client.request('deckConfig',{folderId:child}),
      reader.prepare('SELECT * FROM review_cards WHERE node_id=?').get(id),
    ];
    const before = await state();
    assert.ok(before[2]);
    const estimate = input=>client.request('minimumRetention',input);
    const global = await estimate(undefined);
    const inherited = await estimate({folderId:child});
    assert.equal(global.version,'FSRS-6');
    assert.equal(global.source,'default');
    assert.equal(inherited.version,'FSRS-7');
    assert.equal(inherited.source,'custom');
    assert.deepEqual(await estimate({folderId:parent}),inherited);
    for (const r of [global,inherited]) {
      assert.ok(r.recommendedRetention >= .7 && r.recommendedRetention <= .97);
      assert.ok(Number.isFinite(r.minWorkloadIndex) && r.minWorkloadIndex > 0);
      assert.ok(r.samples > 0 && r.horizonDays > 0);
    }
    for (const bad of [[],{folderId:false},{folderId:''},{folderId:parentId},{folderId:'review-deck:missing'},
        {folderId:child,fsrsVersion:'FSRS-6'}]) await assert.rejects(estimate(bad));
    assert.deepEqual(await state(),before);
  } finally {
    reader?.close();
    db?.close();
    await client?.close();
    rmSync(root,{recursive:true,force:true});
  }
});
