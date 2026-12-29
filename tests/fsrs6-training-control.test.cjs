/** FSRS-6 训练任务控制：同进程跨 Worker 共用、预取消、独立任务、回收与未知/已取消拒绝。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const { getRustCore } = require('../dist/storage-test.cjs');

const core = getRustCore();
const modulePath = resolve(__dirname, '../dist/storage-test.cjs');
let seq = 0;
const taskId = label => `fsrs6-control-${process.pid}-${Date.now()}-${label}-${++seq}`;
const payload = id => JSON.stringify({ taskId: id, items: [] });
const rejectsWith = (method, id, pattern) => assert.throws(() => core[method](payload(id)), pattern);

function runInWorker(calls) {
  return new Promise((resolvePromise, reject) => {
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       const { getRustCore } = require(workerData.modulePath);
       const core = getRustCore();
       parentPort.postMessage(workerData.calls.map(([method, ...args]) => {
         try { return { value: core[method](...args) }; } catch (error) { return { error: error.message }; }
       }));`,
      { eval: true, workerData: { modulePath, calls } },
    );
    worker.once('message', value => (worker.terminate(), resolvePromise(value)));
    worker.once('error', error => (worker.terminate(), reject(error)));
  });
}

test('FSRS-6 训练任务跨 Worker 共用：跨线程预取消与重复调用生效一次', async () => {
  const id = taskId('cross');
  assert.equal(core.fsrs6BeginTask(id), true);
  const worker = await runInWorker([
    ['fsrs6BeginTask', id],
    ['fsrs6CancelTask', id],
    ['fsrs6CancelTask', id],
  ]);
  assert.deepEqual(worker, [{ value: false }, { value: true }, { value: false }]);
  assert.equal(core.fsrs6CancelTask(id), false);
  rejectsWith('fsrs6ComputeParametersJson', id, /训练已取消/);
  rejectsWith('fsrs6EvaluateSplitsJson', id, /训练已取消/);
  assert.deepEqual(await runInWorker([['fsrs6EndTask', id]]), [{ value: true }]);
  assert.equal(core.fsrs6EndTask(id), false);
  rejectsWith('fsrs6ComputeParametersJson', id, /训练任务不存在/);
  rejectsWith('fsrs6EvaluateSplitsJson', id, /训练任务不存在/);
});

test('FSRS-6 训练任务相互独立，结束后可回收复用', async () => {
  const a = taskId('a');
  const b = taskId('b');
  assert.equal(core.fsrs6BeginTask(a), true);
  assert.equal(core.fsrs6BeginTask(b), true);
  assert.deepEqual(await runInWorker([['fsrs6CancelTask', a]]), [{ value: true }]);
  rejectsWith('fsrs6ComputeParametersJson', a, /训练已取消/);
  rejectsWith('fsrs6EvaluateSplitsJson', a, /训练已取消/);
  rejectsWith('fsrs6ComputeParametersJson', b, /没有可用的训练记录/);
  rejectsWith('fsrs6EvaluateSplitsJson', b, /没有可用的训练记录/);
  assert.equal(core.fsrs6EndTask(a), true);
  assert.equal(core.fsrs6EndTask(b), false);
  assert.equal(core.fsrs6BeginTask(a), true);
  rejectsWith('fsrs6ComputeParametersJson', a, /没有可用的训练记录/);
  assert.equal(core.fsrs6CancelTask(a), true);
  rejectsWith('fsrs6EvaluateSplitsJson', a, /训练已取消/);
  assert.equal(core.fsrs6EndTask(a), true);
  assert.equal(core.fsrs6CancelTask(a), false);
  assert.equal(core.fsrs6EndTask(b), false);
});

test('FSRS-6 优化与切分评估拒绝未知任务', () => {
  const id = taskId('missing');
  rejectsWith('fsrs6ComputeParametersJson', id, /训练任务不存在/);
  rejectsWith('fsrs6EvaluateSplitsJson', id, /训练任务不存在/);
  assert.equal(core.fsrs6CancelTask(id), false);
  assert.equal(core.fsrs6EndTask(id), false);
});
