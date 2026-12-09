const assert=require('node:assert/strict');
const {test}=require('node:test');
const {failureKind,SYNC_FAILURE_KINDS}=require('../dist/storage-test.cjs');

const withCause=code=>Object.assign(Error('fetch failed'),{cause:{code}});

test('失败按底层码归口',()=>{
  assert.equal(failureKind(withCause('ECONNREFUSED')),'refused');
  for(const code of ['ECONNRESET','EPIPE','UND_ERR_SOCKET','ERR_STREAM_PREMATURE_CLOSE'])
    assert.equal(failureKind(withCause(code)),'reset',code);
  for(const code of ['EHOSTUNREACH','ENETUNREACH','EADDRNOTAVAIL'])
    assert.equal(failureKind(withCause(code)),'unreachable',code);
  for(const code of ['EAI_AGAIN','ENOTFOUND'])
    assert.equal(failureKind(withCause(code)),'dns',code);
  for(const code of ['UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','ETIMEDOUT'])
    assert.equal(failureKind(withCause(code)),'timeout',code);
});

test('超时也认 TimeoutError（AbortSignal.timeout 抛的就是它）',()=>{
  assert.equal(failureKind(Object.assign(Error('The operation was aborted'),{name:'TimeoutError'})),'timeout');
});

test('HTTP 状态与时钟偏差分开',()=>{
  assert.equal(failureKind(Object.assign(Error('401'),{status:401})),'auth');
  assert.equal(failureKind(Object.assign(Error('408'),{status:408})),'clock');
  assert.equal(failureKind(Object.assign(Error('503'),{status:503})),'http');
  assert.equal(failureKind(Error('本机时钟比 192.168.1.2 快 30 秒，已超过 2 分钟的同步容差')),'clock');
});

test('同步回合内部标了阶段就按阶段归口，不被底层码抢走',()=>{
  const content=Object.assign(Error('卡片内容同步失败'),{cause:{code:'ECONNRESET'},syncStage:'content'});
  assert.equal(failureKind(content),'content');
  assert.equal(failureKind(Object.assign(Error('x'),{syncStage:'settings'})),'settings');
});

test('认不出来的算 other，种类表与实现不脱节',()=>{
  assert.equal(failureKind(new Error('something odd')),'other');
  assert.equal(failureKind(undefined),'other');
  for(const code of ['ECONNREFUSED','ECONNRESET','EHOSTUNREACH','EAI_AGAIN','ETIMEDOUT'])
    assert.ok(SYNC_FAILURE_KINDS.includes(failureKind(withCause(code))),code);
});
