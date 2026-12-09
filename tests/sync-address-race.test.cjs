const assert=require('node:assert/strict');
const {test,beforeEach,afterEach}=require('node:test');
const {firstReachable,ADDRESS_PROBE_STAGGER_MS}=require('../dist/storage-test.cjs');

// firstReachable 的错开定时器是 unref 的（它不能拖住应用退出），而单测进程里没有别的事件源：
// 不挂一个 ref 的定时器撑住事件循环，进程会在探测回调之前就退出，用例全被记成 cancelled。
let keepAlive;
beforeEach(()=>{keepAlive=setTimeout(()=>{},10_000);});
afterEach(()=>{clearTimeout(keepAlive);});

// 假探测：按 answers 里的毫秒数应答，拒绝的地址当作连不上；**要听 signal**（真实 fetch 也是这么被掐断的）
const probeWith=(answers)=>(address,signal)=>new Promise((resolve,reject)=>{
  const answer=answers[address]??'refused';
  if(answer==='refused'){reject(Error('ECONNREFUSED'));return;}
  const timer=setTimeout(()=>resolve('ok'),answer);
  signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(Error('已取消'));},{once:true});
});

test('两条地址：死的那条不再拖住，先回的先试',async()=>{
  const started=Date.now();
  const winner=await firstReachable(probeWith({'lan:38641':'refused','ts:38641':20}),['lan:38641','ts:38641']);
  const spent=Date.now()-started;
  assert.equal(winner,'ts:38641');
  // 旧逻辑要等满 10 秒超时；现在最差也就是「错开 150 ms + 20 ms」
  assert.ok(spent<600,`竞速花了 ${spent} ms，说明还在串行等`);
});

test('主线路有先手：两条都通时就按配置顺序优先',async()=>{
  // a 先拨 0 ms、回 100 ms；b 错开 150 ms 才拨，就算 10 ms 就回也在 160 ms
  assert.equal(await firstReachable(probeWith({'a':100,'b':10}),['a','b']),'a');
});

test('备用线路快得多时，先手也救不了主线路',async()=>{
  assert.equal(await firstReachable(probeWith({'a':400,'b':10}),['a','b']),'b');
});

test('全都不通就交回原来的串行逻辑（返回 undefined）',async()=>{
  assert.equal(await firstReachable(probeWith({}),['a','b']),undefined);
});

test('只有一条地址时不探测',async()=>{
  let probes=0;
  const winner=await firstReachable(()=>{probes+=1;return Promise.resolve('ok');},['only:38641']);
  assert.equal(winner,undefined);
  assert.equal(probes,0,'只有一条地址还去探一次就是白花一个请求');
});

test('总预算兜底：慢吞吞的探测不会把一轮同步拖住',async()=>{
  const started=Date.now();
  const winner=await firstReachable(probeWith({'a':5000,'b':5000}),['a','b'],{staggerMs:20,probeMs:5000,budgetMs:120});
  const spent=Date.now()-started;
  assert.equal(winner,undefined);
  assert.ok(spent<400,`预算 120 ms，实际花了 ${spent} ms`);
});

test('默认错开 150 ms：连续两次探测的间隔看得见',async()=>{
  assert.ok(ADDRESS_PROBE_STAGGER_MS>=100&&ADDRESS_PROBE_STAGGER_MS<=300);
});
