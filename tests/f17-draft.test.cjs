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

  const { DatabaseSync } = require('node:sqlite');

  async function seedDraft(dir) {
    const db = new Repository(dir);
    try {
      const parentId = db.ensureDefaultFolder();
      const first = db.zones.createContainer('review','Parent');
      const decks = [first, db.zones.createContainer('review','Child',first), db.zones.createContainer('review','Peer')];
      const service = await StudyService.create(db);
      const {settings,shortcuts} = service.config();
      await service.saveConfig({settings:{...settings, rescheduleOnChange:true, fsrsVersion:'FSRS-6', fsrsWeights:[], dayStartHour:4},shortcuts});
      await service.saveDeckConfig({folderId:decks[1],overrides:{desiredRetention:.91}});
      const log = db.query(`INSERT INTO review_log
        (event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
        VALUES(?,?,?,?,'fixture',?,'{}','{}')`);
      db.transaction(()=>{
        for(let i=0;i<30;i++){
          const id=db.create({kind:'cloze',parentId,title:'Card'+i,content:'Q',answer:'A'}).node.id;
          service.register(id);
          service.setEnabled(id,true);
          db.zones.moveCards('review',[id],decks[Math.floor(i/10)]);
          for(let j=0;j<10;j++)
            log.run('audit-'+i+'-'+j,id,Date.UTC(2025,0,2+j*j,12,i),j?1+(i+j)%4:3,JSON.stringify({state:j?2:1}));
        }
        // 另放一张历史连续的成熟卡，误触发重排时能观察到实际到期变动。
        const id=db.create({kind:'cloze',parentId,title:'Mature',content:'Q',answer:'A'}).node.id;
        service.register(id);
        service.setEnabled(id,true);
        db.zones.moveCards('review',[id],decks[1]);
        const prior=JSON.parse(db.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state);
        const due=Date.UTC(2030,4,1);
        const state={...prior,state:2,reps:2,difficulty:5,stability:20,lastReviewAt:new Date(Date.UTC(2025,5,2)),dueAt:new Date(due)};
        db.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state),due,id);
        require('./seed-review-history.cjs')(db,id,state);
      });
      return decks;
    } finally {db.close();}
  }

  function inspect(dir) {
    const db = new DatabaseSync(path.join(dir,'library.sqlite'),{readOnly:true});
    try {
      const setting=key=>db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
      return {
        draft:setting('optimizationDraftV1'),
        active:{
          progress:setting('optimizationBatchV1'),
          settings:setting('studySettings'),
          overrides:db.prepare('SELECT * FROM deck_settings ORDER BY folder_id').all(),
          schedule:db.prepare('SELECT * FROM review_cards ORDER BY node_id').all(),
        },
      };
    } finally {db.close();}
  }

  async function restart(dir,run) {
    const trained=new Int32Array(new SharedArrayBuffer(4));
    const client=new DatabaseClient(new Worker(__filename,{
      workerData:{libraryDir:dir,trashDir:dir+'-trash',locale:'en',trained},
    }),()=>{});
    try {
      await client.ready;
      const call=(action,token)=>client.request('optimizeBatchDraft',action==='status'?{action}:{action,token});
      await run(call,()=>Atomics.load(trained,0),(action,payload)=>client.request(action,payload));
    } finally {await client.close();}
  }

  test('开启重排的层级候选可跨 Worker 暂存与复核，完成、拒旧及放弃均不应用参数或排程',async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'kn-draft-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
    const dir=path.join(root,'library'),decks=await seedDraft(dir);
    const effective=async request=>[
      await request('configGet'),
      ...await Promise.all(decks.map(folderId=>request('deckConfig',{folderId}))),
    ];
    let before,settings,paused,ready,discarded,staged;
    const candidates=()=>JSON.parse(inspect(dir).draft).items.map(item=>item.prior?.candidate);
    const unchanged=async request=>{
      assert.deepEqual(inspect(dir).active,before);
      assert.deepEqual(await effective(request),settings);
    };
    await restart(dir,async (call,calls,request)=>{
      before=inspect(dir).active;
      settings=await effective(request);
      assert.equal(settings[0].settings.rescheduleOnChange,true);
      const initial=await call('status');
      assert.equal(initial.phase,'idle');
      assert.equal(initial.enabled,true);
      assert.equal((await request('optimizeBatch',{action:'status'})).enabled,false);
      const initialTask=await call('start',initial.token);
      assert.equal(initialTask.total,4);
      assert.equal(initialTask.phase,'running');
      assert.equal(calls(),0);
      const global=await call('step',initialTask.token);
      assert.equal(global.results[0].folderId,null);
      assert.equal(global.results[0].status,'staged');
      assert.equal(global.saved,undefined);
      staged=candidates()[0];
      assert.equal(staged.fsrsVersion,'FSRS-6');
      assert.equal(staged.fsrsWeights.length,21);
      assert.ok(staged.fsrsWeights.every(Number.isFinite));
      assert.equal(calls(),1);
      await unchanged(request);
      paused=await call('step',global.token);
      assert.equal(calls(),2);
      assert.deepEqual(paused.results.map(row=>row.folderId),[null,decks[0]]);
      assert.ok(paused.results.every(row=>['staged','skipped'].includes(row.status)));
      const checkpoint=inspect(dir).draft;
      assert.ok(checkpoint);
      await assert.rejects(call('step',global.token));
      await assert.rejects(call('discard',global.token));
      assert.equal(inspect(dir).draft,checkpoint);
      await unchanged(request);
    });
    await restart(dir,async (call,calls,request)=>{
      assert.deepEqual(await call('status'),paused);
      const resumed=await call('resume',paused.token);
      assert.deepEqual(resumed.results,paused.results);
      assert.deepEqual(candidates()[0],staged);
      assert.notEqual(resumed.token,paused.token);
      assert.equal(calls(),0);
      await assert.rejects(call('step',paused.token));
      let state=resumed;
      for(const expected of [decks[1],decks[2]]){
        state=await call('step',state.token);
        assert.equal(state.saved,undefined);
        assert.equal(state.results.at(-1).folderId,expected);
        assert.ok(['staged','skipped'].includes(state.results.at(-1).status));
        await unchanged(request);
      }
      assert.equal(calls(),2);
      assert.equal(state.phase,'ready');
      assert.deepEqual(state.results.slice(0,2),paused.results);
      assert.deepEqual(state.results.map(row=>row.folderId),[null,...decks]);
      assert.deepEqual(candidates().map(Boolean),state.results.map(row=>row.status==='staged'));
      ready=state;
    });
    await restart(dir,async (call,calls,request)=>{
      assert.deepEqual(await call('status'),ready);
      const snapshot=inspect(dir).draft;
      await assert.rejects(call('step',ready.token));
      assert.equal(inspect(dir).draft,snapshot);
      const refreshed=await call('resume',ready.token);
      assert.equal(refreshed.phase,'ready');
      assert.deepEqual(refreshed.results,ready.results);
      assert.deepEqual(candidates()[0],staged);
      discarded=await call('discard',refreshed.token);
      assert.deepEqual(candidates(),[]);
      assert.equal(discarded.phase,'idle');
      assert.deepEqual(discarded.results,[]);
      await assert.rejects(call('step',ready.token));
      await assert.rejects(call('discard',ready.token));
      assert.equal(calls(),0);
      await unchanged(request);
    });
    await restart(dir,async(call,calls,request)=>{
      assert.deepEqual(await call('status'),discarded);
      const task=await call('start',discarded.token);
      const first=await call('step',task.token);
      assert.equal(calls(),1);
      assert.equal((await call('discard',first.token)).phase,'idle');
      await unchanged(request);
    });
  });

  test('关闭改参重排时旧批量仍可逐组提交，候选入口不能运行或消费旧批次令牌',async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'kn-draft-off-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
    const dir=path.join(root,'library');
    await seedDraft(dir);
    await restart(dir,async (draft,calls,request)=>{
      const config=await request('configGet');
      await request('configSave',{settings:{...config.settings,rescheduleOnChange:false},shortcuts:config.shortcuts});
      const disabled=await draft('status');
      assert.equal(disabled.enabled,false);
      const before=inspect(dir);
      await assert.rejects(draft('start',disabled.token));
      assert.deepEqual(inspect(dir),before);
      const live=await request('optimizeBatch',{action:'status'});
      assert.equal(live.enabled,true);
      const running=await request('optimizeBatch',{action:'start',token:live.token});
      await assert.rejects(draft('step',running.token));
      assert.equal(calls(),0);
      const applied=await request('optimizeBatch',{action:'step',token:running.token});
      assert.equal(calls(),1);
      assert.equal(applied.results[0].status,'applied');
      assert.equal(applied.saved,'configSave');
      assert.ok((await request('configGet')).settings.fsrsWeights.length>0);
      const after=inspect(dir);
      assert.equal(after.draft,before.draft);
      assert.notEqual(after.active.progress,before.active.progress);
      assert.deepEqual(after.active.schedule,before.active.schedule);
    });
  });

  test('07-01 批量草稿恢复按序线性累积继承：无变化/父组改参/移组/失败组均与全量重算一致且配置读取线性有界', async t => {
    const { buildSync } = require('esbuild');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-0701-linear-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
    const bundle = path.join(root, 'opt.cjs');
    buildSync({
      stdin: {
        contents: [
          "export { runOptimizationBatch, optimizationScope } from './src/study/optimization-batch';",
          "export { optimizationFingerprint } from './src/study/analytics';",
          "export { DeckProfiles } from './src/folders/decks';",
        ].join('\n'),
        resolveDir: path.resolve(__dirname, '..'),
      },
      platform: 'node',
      format: 'cjs',
      bundle: true,
      external: ['electron', 'sharp', '@open-spaced-repetition/binding'],
      outfile: bundle,
    });
    const { runOptimizationBatch, optimizationScope, optimizationFingerprint, DeckProfiles } = require(bundle);

    const dir = path.join(root, 'lib');
    const db = new Repository(dir);
    try {
      const parentId = db.ensureDefaultFolder();
      const s = await StudyService.create(db);
      const { settings, shortcuts } = s.config();
      await s.saveConfig({
        settings: { ...settings, rescheduleOnChange: true, fsrsVersion: 'FSRS-6', fsrsWeights: [] },
        shortcuts,
      });

      const deckIds = [];
      let prev = null;
      for (let i = 0; i < 30; i++) {
        const parent = i % 4 === 0 ? null : prev;
        const did = db.zones.createContainer('review', 'D' + i, parent);
        deckIds.push(did);
        prev = did;
      }
      const log = db.query(`INSERT INTO review_log
        (event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
        VALUES(?,?,?,?,'fixture',?,'{}','{}')`);
      db.transaction(() => {
        for (let i = 0; i < deckIds.length; i++) {
          const cid = db.create({ parentId, kind: 'cloze', title: 'C' + i, content: 'q', answer: 'a' }).node.id;
          s.register(cid);
          s.setEnabled(cid, true);
          db.zones.moveCards('review', [cid], deckIds[i]);
          for (let j = 0; j < 50; j++)
            log.run(`e-${i}-${j}`, cid, Date.UTC(2025, 0, 2 + j, 12, i % 60), 3, JSON.stringify({ state: j ? 2 : 1 }));
        }
      });
      await s.hierarchyChanged();

      const scope = optimizationScope(s);
      const sampleWeights = [
        0.2, 1.2, 3.1, 15.6, 7.1, 0.5, 1.4, 0.001, 1.5, 0.1, 1.0, 1.9, 0.1, 0.2, 2.2, 0.2, 2.9, 0.5, 0.6, 0.1, 0.2,
      ];

      // 逐组比对增量 stageOverrides 与全量新建 DeckProfiles 的有效配置完全一致
      const incProfiles = new DeckProfiles(db, s.config().settings);
      let fullSettings = s.config().settings;
      const fullChanges = [];
      const items = scope.map(x => ({ ...x }));
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const freshProfiles = new DeckProfiles(db, fullSettings, fullChanges);
        const effFresh = item.folderId ? freshProfiles.resolve(item.folderId) : fullSettings;
        const effInc = item.folderId ? incProfiles.resolve(item.folderId) : incProfiles.global;
        assert.deepEqual(effInc.fsrsWeights, effFresh.fsrsWeights);
        assert.equal(effInc.fsrsVersion, effFresh.fsrsVersion);
        if (i < items.length - 1) {
          const fp = optimizationFingerprint(db, {
            folderId: item.folderId,
            modelVersion: effFresh.fsrsVersion,
            ignoreRevlogsBefore: effFresh.ignoreRevlogsBefore,
            nextDayStartsAt: s.config().settings.dayStartHour,
            timezone: 'UTC',
            enableShortTerm: effFresh.enableShortTerm,
            currentWeights: effFresh.fsrsWeights,
            comparisonProfile: effFresh,
          });
          const candidate = {
            fsrsVersion: 'FSRS-6',
            fsrsWeights: sampleWeights.map(w => +(w + (i % 7) * 0.001).toFixed(4)),
          };
          item.prior = {
            fingerprint: fp,
            result: { folderId: item.folderId, title: item.title, status: 'staged', count: item.count, reason: 'ok' },
            candidate,
          };
          incProfiles.stageOverrides(item.folderId, candidate);
          if (!item.folderId) fullSettings = { ...fullSettings, ...candidate };
          else fullChanges.push({ folderId: item.folderId, overrides: candidate });
        }
      }

      // 1) 无变化恢复：复用全部 30 项，且 listDeckOverrides 只读 1 次、deckConfig 只在 scope 读 30 次（零平方放大）
      db.setSetting('optimizationDraftV1', { token: 'tok-ok', items, cursor: items.length - 1 });
      let deckConfigReads = 0;
      let overrideListReads = 0;
      const origDeckConfig = s.deckConfig.bind(s);
      s.deckConfig = id => {
        deckConfigReads++;
        return origDeckConfig(id);
      };
      const origListOverrides = db.directory.listDeckOverrides.bind(db.directory);
      db.directory.listDeckOverrides = () => {
        overrideListReads++;
        return origListOverrides();
      };
      const resumed = await runOptimizationBatch(s, { action: 'resume', token: 'tok-ok' }, true);
      assert.equal(resumed.results.length, 30);
      assert.equal(overrideListReads, 1, '增量前缀仅应读取 1 次牌组覆盖表');
      assert.equal(deckConfigReads, db.reviewDecks().length, '除 optimizationScope 逐组扫描一次外不再平方级调用 deckConfig');
      s.deckConfig = origDeckConfig;
      db.directory.listDeckOverrides = origListOverrides;

      // 2) 中途训练失败组：在首个失败处停止复用
      const withFailure = structuredClone(items);
      withFailure[5].prior.result.status = 'failed';
      db.setSetting('optimizationDraftV1', { token: 'tok-fail', items: withFailure, cursor: 10 });
      const failRes = await runOptimizationBatch(s, { action: 'resume', token: 'tok-fail' }, true);
      assert.equal(failRes.results.length, 5);

      // 3) 修改父组参数：父组及其后继在首个变化处停止复用，且旧草稿不能直接 preview 提交
      const fullItems = structuredClone(items);
      const lastItem = fullItems.at(-1);
      lastItem.prior = {
        fingerprint: 'dummy-last',
        result: { folderId: lastItem.folderId, title: lastItem.title, status: 'staged', count: lastItem.count, reason: 'ok' },
        candidate: { fsrsVersion: 'FSRS-6', fsrsWeights: sampleWeights },
      };
      await s.saveDeckConfig({ folderId: deckIds[4], overrides: { enableShortTerm: false } });
      db.setSetting('optimizationDraftV1', { token: 'tok-mod', items: fullItems, cursor: fullItems.length });
      await assert.rejects(() => runOptimizationBatch(s, { action: 'preview', token: 'tok-mod' }, true));
      const modRes = await runOptimizationBatch(s, { action: 'resume', token: 'tok-mod' }, true);
      assert.equal(modRes.results.length, 5, '索引 0..4 未受影响，索引 5 (deckIds[4]) 处停止复用');

      // 4) 移动子组位置：将 deckIds[2] 移出 deckIds[0] 子树，索引 0（全局）仍复用，索引 1（deckIds[0]）处立即停止复用
      db.zones.moveContainer('review', deckIds[2], deckIds[8]);
      await s.hierarchyChanged();
      db.setSetting('optimizationDraftV1', { token: 'tok-move', items: structuredClone(items), cursor: items.length - 1 });
      const moveRes = await runOptimizationBatch(s, { action: 'resume', token: 'tok-move' }, true);
      assert.equal(moveRes.results.length, 1, '移动 deckIds[2] 后其原祖先 deckIds[0] 指纹变化，仅保留索引 0 全局复用');
    } finally {
      db.close();
    }
  });
}
