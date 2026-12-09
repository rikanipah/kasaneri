const {test}=require('node:test');
const assert=require('node:assert/strict');
const {syncErrorMessage,fetchCauseDetail}=require('../dist/storage-test.cjs');

const fetchFailed=cause=>Object.assign(new TypeError('fetch failed'),{cause,path:'/sync/ping'});

test('fetch failed 会带出底层原因（中继断开/拒连/不可达/解析失败）',()=>{
  const reset=syncErrorMessage(fetchFailed({code:'ECONNRESET',syscall:'read',message:'read ECONNRESET'}));
  assert.match(reset,/中途断开/);
  assert.match(reset,/code=ECONNRESET/);

  const refused=syncErrorMessage(fetchFailed({code:'ECONNREFUSED',address:'100.96.45.83',port:38641}));
  assert.match(refused,/连接被拒绝/);
  assert.match(refused,/addr=100\.96\.45\.83:38641/);

  const unreachable=syncErrorMessage(fetchFailed({code:'EHOSTUNREACH',address:'192.168.142.187',port:38641}));
  assert.match(unreachable,/不可达/);

  const dns=syncErrorMessage(fetchFailed({code:'ENOTFOUND'}));
  assert.match(dns,/解析失败/);

  const connectTimeout=syncErrorMessage(fetchFailed({code:'UND_ERR_CONNECT_TIMEOUT'}));
  assert.match(connectTimeout,/超时/);

  const socket=syncErrorMessage(fetchFailed({code:'UND_ERR_SOCKET'}));
  assert.match(socket,/中途断开/);
});

test('接口路径会跟在提示后面，看得出卡在哪一步',()=>{
  const message=syncErrorMessage(fetchFailed({code:'ECONNRESET'}));
  assert.match(message,/\[\/sync\/ping\]/);
});

test('HTTP 状态与超时仍有专门说法',()=>{
  const unauthorized=Object.assign(Error('x'),{status:401});
  assert.match(syncErrorMessage(unauthorized),/401/);
  const timeout=Object.assign(Error('timeout'),{name:'TimeoutError',path:'/sync/ping'});
  assert.match(syncErrorMessage(timeout),/超时/);
  assert.match(syncErrorMessage(timeout),/\[\/sync\/ping\]/);
});

test('没有 cause 时保持原文，不额外加噪声',()=>{
  assert.equal(fetchCauseDetail(Error('boom')),'');
  assert.equal(syncErrorMessage(Error('boom')),'boom');
  assert.equal(syncErrorMessage('plain'),'plain');
});
