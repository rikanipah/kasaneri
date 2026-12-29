const { test } = require('node:test');
const assert = require('node:assert/strict');
const { syncErrorMessage } = require('../dist/storage-test.cjs');

const fetchFailed = (cause, path = '/sync/events') =>
  Object.assign(new TypeError('fetch failed'), cause ? { cause, path } : { path });

test('断连、超时且仍有待核实批次时显示“结果待核实”并保留原详情', () => {
  const reset = syncErrorMessage(
    fetchFailed({ code: 'ECONNRESET', syscall: 'read', message: 'read ECONNRESET' }),
    2,
  );
  assert.match(reset, /结果待核实/);
  assert.match(reset, /中途断开/);
  assert.match(reset, /code=ECONNRESET/);
  assert.match(reset, /\[\/sync\/events\]/);

  const socket = syncErrorMessage(fetchFailed({ code: 'UND_ERR_SOCKET' }), 1);
  assert.match(socket, /结果待核实/);
  assert.match(socket, /中途断开/);

  const timeout = Object.assign(Error('timeout'), { name: 'TimeoutError', path: '/sync/ping' });
  const timedOut = syncErrorMessage(timeout, 3);
  assert.match(timedOut, /结果待核实/);
  assert.match(timedOut, /超时/);
  assert.match(timedOut, /\[\/sync\/ping\]/);

  const headers = syncErrorMessage(fetchFailed({ code: 'UND_ERR_HEADERS_TIMEOUT' }), 1);
  assert.match(headers, /结果待核实/);
  assert.match(headers, /超时/);
});

test('无有效回执且仍有待核实批次时显示“结果待核实”并保留原错误', () => {
  const failed = syncErrorMessage(fetchFailed(), 1);
  assert.match(failed, /结果待核实/);
  assert.match(failed, /fetch failed/);

  const bare = syncErrorMessage(Error('对端关闭前未返回回执'), 4);
  assert.match(bare, /结果待核实/);
  assert.match(bare, /对端关闭前未返回回执/);
});

test('待核实批次为 0 或未提供时不显示“结果待核实”', () => {
  for (const awaiting of [0, undefined]) {
    const reset = syncErrorMessage(fetchFailed({ code: 'ECONNRESET' }), awaiting);
    assert.doesNotMatch(reset, /结果待核实/);
    assert.match(reset, /中途断开/);
    assert.match(reset, /code=ECONNRESET/);

    const timeout = Object.assign(Error('timeout'), { name: 'TimeoutError', path: '/sync/ping' });
    const timedOut = syncErrorMessage(timeout, awaiting);
    assert.doesNotMatch(timedOut, /结果待核实/);
    assert.match(timedOut, /超时/);
    assert.match(timedOut, /\[\/sync\/ping\]/);

    const bare = syncErrorMessage(Error('对端关闭前未返回回执'), awaiting);
    assert.doesNotMatch(bare, /结果待核实/);
    assert.match(bare, /对端关闭前未返回回执/);
  }
});

test('明确的 401、403、421 拒绝即使仍有待核实批次也不显示“结果待核实”', () => {
  const unauthorized = syncErrorMessage(
    Object.assign(Error('unauthorized'), { status: 401, cause: { code: 'ECONNRESET' } }),
    5,
  );
  assert.doesNotMatch(unauthorized, /结果待核实/);
  assert.match(unauthorized, /401/);

  const forbidden = syncErrorMessage(Object.assign(Error('forbidden'), { status: 403 }), 5);
  assert.doesNotMatch(forbidden, /结果待核实/);
  assert.ok(forbidden.length > 0);

  const mismatch = syncErrorMessage(
    Object.assign(Error('mismatched request'), { status: 421, cause: { code: 'UND_ERR_SOCKET' } }),
    5,
  );
  assert.doesNotMatch(mismatch, /结果待核实/);
  assert.ok(mismatch.length > 0);
});
