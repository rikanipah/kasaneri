const test = require('node:test');
const assert = require('node:assert/strict');
const { WorkerTaskQueue, isLowPriorityAction } = require('../dist/storage-test.cjs');

test('WorkerTaskQueue 优先执行交互请求，避免被排队中的后台重读阻塞', async () => {
  const order = [];
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let doneResolve;
  const allDone = new Promise(resolve => { doneResolve = resolve; });

  const queue = new WorkerTaskQueue(
    async task => {
      if (task.id === 'bg-1') await firstGate;
      order.push(task.id);
      if (order.length === 5) doneResolve();
    },
    task => isLowPriorityAction(task.action),
    8,
  );

  // 先压入 3 个后台预览，第 1 个立刻开始执行，后 2 个排队
  queue.enqueue({ id: 'bg-1', action: 'preview' });
  queue.enqueue({ id: 'bg-2', action: 'preview' });
  queue.enqueue({ id: 'bg-3', action: 'graphData' });
  // 此时交互操作插队进入高优通道
  queue.enqueue({ id: 'hi-1', action: 'openCard' });
  queue.enqueue({ id: 'hi-2', action: 'save' });

  assert.deepEqual(queue.pending(), { high: 2, low: 2 });
  releaseFirst();
  await allDone;

  assert.deepEqual(order, ['bg-1', 'hi-1', 'hi-2', 'bg-2', 'bg-3']);
});

test('WorkerTaskQueue 具备防饿死机制，连续高优突发后仍会调度低优任务', async () => {
  const order = [];
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  let doneResolve;
  const allDone = new Promise(resolve => { doneResolve = resolve; });

  const queue = new WorkerTaskQueue(
    async task => {
      if (task.id === 'seed') await firstGate;
      order.push(task.id);
      if (order.length === 6) doneResolve();
    },
    task => isLowPriorityAction(task.action),
    2,
  );

  queue.enqueue({ id: 'seed', action: 'preview' });
  queue.enqueue({ id: 'low-1', action: 'optimizeDeck' });
  queue.enqueue({ id: 'hi-1', action: 'save' });
  queue.enqueue({ id: 'hi-2', action: 'save' });
  queue.enqueue({ id: 'hi-3', action: 'save' });
  queue.enqueue({ id: 'hi-4', action: 'save' });

  releaseFirst();
  await allDone;

  // maxHighBurst=2：连跑 2 个高优后必穿插 1 个低优
  assert.deepEqual(order, ['seed', 'hi-1', 'hi-2', 'low-1', 'hi-3', 'hi-4']);
});

test('WorkerTaskQueue 单个任务抛错不阻塞后续队列，且所有写动作均属高优', async () => {
  const executed = [];
  let doneResolve;
  const allDone = new Promise(resolve => { doneResolve = resolve; });

  const queue = new WorkerTaskQueue(
    async task => {
      executed.push(task.id);
      if (task.id === 'fail') throw Error('boom');
      if (task.id === 'after') doneResolve();
    },
    task => isLowPriorityAction(task.action),
  );

  queue.enqueue({ id: 'fail', action: 'save' });
  queue.enqueue({ id: 'after', action: 'get' });
  await allDone;

  assert.deepEqual(executed, ['fail', 'after']);
  for (const writeAction of ['save', 'create', 'rename', 'move', 'remove', 'reviewGrade', 'deckConfigSave', 'syncApplyOps', 'syncSettingsReceive', 'close']) {
    assert.equal(isLowPriorityAction(writeAction), false, `${writeAction} 必须为高优`);
  }
  for (const bgAction of ['preview', 'optimizeDeck', 'graphData', 'statistics', 'syncIdsAll']) {
    assert.equal(isLowPriorityAction(bgAction), true, `${bgAction} 应为低优`);
  }
});

test('11-03 跨区全链路（导入→编辑失败重试→制卡→复习→同步防重→撤销→重开）并发统计与检索，测量排队等待并核对一致', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { performance } = require('node:perf_hooks');
  const { Worker } = require('node:worker_threads');
  const { Repository, StudyService, DatabaseClient, openLibraryV48, collectSyncOps, applySyncOps } =
    require('../dist/storage-test.cjs');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-1103-pipeline-'));
  const libA = path.join(root, 'libA');
  const libB = path.join(root, 'libB');
  let client;
  t.after(async () => {
    if (client) await client.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  // 1) 初始化 A/B 两座合成 V48 资料库并批量导入初始卡片
  const initTime = Date.UTC(2026, 11, 20, 10);
  const { repository: seedA } = await openLibraryV48(libA, path.join(root, 'bakA'), initTime);
  const folderId = 'folder-pipeline-1103';
  const importedRows = [
    {
      id: folderId,
      parentId: null,
      sourceId: null,
      kind: 'folder',
      title: '跨区目录',
      content: '',
      answer: '',
      anchor: null,
      position: 0,
    },
  ];
  for (let i = 0; i < 60; i++) {
    importedRows.push({
      id: `imp-${String(i).padStart(3, '0')}`,
      parentId: folderId,
      sourceId: null,
      kind: i % 2 === 0 ? 'topic' : 'cloze',
      title: `导入样本_${i}`,
      content: `导入正文段落 ${i} 关键词跨区测试`,
      answer: i % 2 === 0 ? '' : `答案_${i}`,
      anchor: null,
      position: i + 1,
    });
  }
  seedA.importData(importedRows, 'pipeline-import');
  seedA.close();
  fs.cpSync(libA, libB, { recursive: true });

  // 2) 启动真实 Worker 服务 A
  client = new DatabaseClient(
    new Worker(path.resolve(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir: libA, trashDir: path.join(root, 'trashA'), expectedSchema: 48, locale: 'zh-CN' },
    }),
    () => {},
  );
  await client.ready;
  const req = (action, payload) => client.request(action, payload);

  // 3) 并发压入重负载后台任务（statistics / readingStatistics / graphData / syncIdsAll）同时交替执行前台高优检索与读写
  const fgSamples = [];
  let bgCompleted = 0;
  const bgPromises = [
    req('statistics', {}).then(() => bgCompleted++),
    req('readingStatistics', {}).then(() => bgCompleted++),
    req('graphData', {}).then(() => bgCompleted++),
    req('syncIdsAll', {}).then(() => bgCompleted++),
    req('statistics', {}).then(() => bgCompleted++),
    req('graphData', {}).then(() => bgCompleted++),
  ];

  const measureFg = async (label, fn) => {
    const t0 = performance.now();
    const result = await fn();
    fgSamples.push({ label, ms: performance.now() - t0 });
    return result;
  };

  // 3a) 编辑：先注入过时修订号失败，确认调用方明确收到错误且队列不阻塞，再以正确修订号重试落盘
  const targetId = 'imp-000';
  const beforeEdit = await measureFg('get', () => req('get', { id: targetId }));
  await assert.rejects(
    () => req('save', { id: targetId, revision: beforeEdit.revision + 99, content: '冲突写入', answer: '' }),
    /其他位置修改|修订|冲突/,
  );
  const saved = await measureFg('save', () =>
    req('save', { id: targetId, revision: beforeEdit.revision, content: '跨区编辑后正文', answer: '' }),
  );
  assert.equal(saved.revision, beforeEdit.revision + 1);

  // 3b) 制卡（新建检测卡并加入复习）+ 检索对照
  const created = await measureFg('create', () =>
    req('create', {
      kind: 'cloze',
      parentId: folderId,
      title: '跨区新检测卡',
      content: '跨区检测问题',
      answer: '跨区检测答案',
    }),
  );
  const newCardId = created.node.id;
  await measureFg('setEnabled', () => req('setStudyEnabled', { id: newCardId, enabled: true }));
  const searchHits = await measureFg('search', () => req('search', { query: '跨区编辑后正文' }));
  assert.ok(searchHits.some(row => row.id === targetId));

  // 3c) 复习评分（对 A/B 共有的导入检测卡 imp-001 启用复习、定位并评分）
  const reviewCardId = 'imp-001';
  await measureFg('setEnabledShared', () => req('setStudyEnabled', { id: reviewCardId, enabled: true }));
  let session = await measureFg('reviewStart', () => req('reviewStart', { mode: 'cards' }));
  session = await measureFg('reviewFocus', () => req('reviewFocus', { id: reviewCardId, mode: 'cards' }));
  assert.equal(session.item.id, reviewCardId);
  const gradedEventId = session.item.token;
  await measureFg('reviewGrade', () =>
    req('reviewGrade', {
      sessionId: session.sessionId,
      token: gradedEventId,
      revision: session.item.revision,
      rating: 3,
    }),
  );

  // 等待全部并发后台任务完成（验证无饿死）
  await Promise.all(bgPromises);
  assert.equal(bgCompleted, 6);

  // 4) 模拟同步到对端 B（含重复投递防重：先传一次，模拟丢回执后再重传一次，确认零重复事件）
  await client.close();
  client = null;
  const dbA = new Repository(libA);
  const dbB = new Repository(libB);
  try {
    const studyB = await StudyService.create(dbB);
    studyB.register(reviewCardId);
    studyB.setEnabled(reviewCardId, true);

    const ops = collectSyncOps(dbA, [gradedEventId]);
    assert.equal(ops.length, 1);
    const firstApply = applySyncOps(dbB, ops);
    assert.equal(firstApply.applied, 1);
    const retryApply = applySyncOps(dbB, ops);
    assert.equal(retryApply.applied, 0);
    assert.equal(retryApply.skipped, 1);
    const bLogs = dbB.query('SELECT event_id FROM review_log WHERE node_id=?').all(reviewCardId);
    assert.equal(bLogs.length, 1, '重复投递不得产生重复评分历史');
  } finally {
    dbA.close();
    dbB.close();
  }

  // 5) 重新拉起 Worker 执行撤销并正常关闭，最后直接重开 SQLite 核对正文、排程、计数与历史完全一致
  client = new DatabaseClient(
    new Worker(path.resolve(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir: libA, trashDir: path.join(root, 'trashA'), expectedSchema: 48, locale: 'zh-CN' },
    }),
    () => {},
  );
  await client.ready;
  await client.request('reviewUndo', { eventId: gradedEventId });
  await client.close();
  client = null;

  const verifyDb = new Repository(libA);
  try {
    assert.equal(verifyDb.getNode(targetId).content, '跨区编辑后正文');
    assert.equal(verifyDb.getNode(newCardId).title, '跨区新检测卡');
    const reviewRow = verifyDb.query('SELECT reps, stage FROM review_cards WHERE node_id=?').get(reviewCardId);
    assert.equal(reviewRow.reps, 0, '撤销后复习次数应回退为 0');
    const logRow = verifyDb.query('SELECT undone_at FROM review_log WHERE event_id=?').get(gradedEventId);
    assert.ok(logRow && logRow.undone_at !== null, '撤销后历史保留原记录及撤销标记');
    const verifyStudy = await StudyService.create(verifyDb);
    const counts = verifyStudy.counts();
    assert.ok((counts[folderId]?.new ?? 0) >= 2, '重开后目录新卡计数应完整恢复');
  } finally {
    verifyDb.close();
  }

  // 记录并断言前台响应延迟分位有界
  const sortedMs = fgSamples.map(s => s.ms).sort((a, b) => a - b);
  const p50 = sortedMs[Math.floor(sortedMs.length * 0.5)];
  const p95 = sortedMs[Math.min(sortedMs.length - 1, Math.floor(sortedMs.length * 0.95))];
  assert.ok(Number.isFinite(p50) && Number.isFinite(p95) && p95 < 10000);
});
