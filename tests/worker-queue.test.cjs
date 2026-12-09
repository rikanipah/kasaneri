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
