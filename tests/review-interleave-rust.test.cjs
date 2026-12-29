/** 复习队列交织接入共享 Rust 核心的契约与差分验证。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { buildSync } = require('esbuild');

const moduleRef = { exports: {} };
const bundle = buildSync({
  stdin: {
    contents: `export { interleave } from './src/study/queue/index';`,
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  loader: { '.md': 'text' },
});
new Function('module', 'require', bundle.outputFiles[0].text)(moduleRef, require);
const { interleave } = moduleRef.exports;

/** 原桌面 TS 逐条公式，用作差分基准。 */
function baselineInterleave(review, fresh) {
  const result = [];
  if (!fresh.length) return [...review];
  if (!review.length) return [...fresh];
  const ratio = (review.length + 1) / (fresh.length + 1);
  let i = 0;
  let j = 0;
  while (i < review.length || j < fresh.length) {
    if (j >= fresh.length) {
      result.push(review[i++]);
      continue;
    }
    if (i >= review.length) {
      result.push(fresh[j++]);
      continue;
    }
    if ((j + 1) * ratio < i + 1) result.push(fresh[j++]);
    else result.push(review[i++]);
  }
  return result;
}

function list(prefix, n) {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}`);
}

test('reviewInterleave: op 仅传两列表长度，返回布尔掩码', () => {
  const calls = [];
  const core = require('../dist/storage-test.cjs').getRustCore();
  assert.ok(core, '必须加载共享 Rust 核心');
  const original = core.domainCallJson;
  core.domainCallJson = (op, argsJson) => {
    calls.push({ op, args: JSON.parse(argsJson) });
    return original.call(core, op, argsJson);
  };
  try {
    assert.deepEqual(interleave(list('R', 4), list('F', 2)), ['R0', 'F0', 'R1', 'R2', 'F1', 'R3']);
  } finally {
    core.domainCallJson = original;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'reviewInterleave');
  assert.deepEqual(calls[0].args, { first: 4, second: 2 });
  assert.ok(Array.isArray(JSON.parse(original.call(core, 'reviewInterleave', '{"first":4,"second":2}'))));
});

test('reviewInterleave: 与原 TS 逐条公式全网格差分一致', () => {
  for (let a = 0; a <= 24; a++) {
    for (let b = 0; b <= 24; b++) {
      const r = list('R', a);
      const f = list('F', b);
      assert.deepEqual(interleave(r, f), baselineInterleave(r, f), `a=${a}, b=${b}`);
    }
  }
});

test('reviewInterleave: 保持各列表内部顺序与元素身份', () => {
  const r = list('R', 7);
  const f = list('F', 5);
  const out = interleave(r, f);
  assert.equal(out.length, 12);
  assert.deepEqual(out.filter(x => x.startsWith('R')), r);
  assert.deepEqual(out.filter(x => x.startsWith('F')), f);
});
