const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {test}=require('node:test');
const {pullAsset,ASSET_PARALLEL_CHUNKS,CONTENT_ASSET_CHUNK}=require('../dist/storage-test.cjs');

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

/** 假对端 + 假接收端：记录并发度、块顺序，拼出文件核对哈希。 */
function harness(bytes,{resumeOffset=0,latencyMs=12,missingAt=null}={}){
  const id=createHash('sha256').update(bytes).digest('hex');
  const received=[];
  const requested=[];
  let active=0;
  let peak=0;
  const peer={
    filename:'pic.bin',mime:'image/png',size:bytes.length,
  };
  const post=async(path,payload)=>{
    assert.equal(path,'/sync/content/asset');
    requested.push(payload.offset);
    active+=1;peak=Math.max(peak,active);
    await wait(latencyMs);
    active-=1;
    if(payload.offset===missingAt)return {chunk:null};
    const end=Math.min(payload.offset+CONTENT_ASSET_CHUNK,bytes.length);
    return {chunk:{...peer,offset:payload.offset,data:bytes.subarray(payload.offset,end).toString('base64')}};
  };
  const call=async(action,payload)=>{
    if(action==='syncContentAssetResume')return {offset:resumeOffset};
    if(action==='syncContentAssetAbort')return true;
    if(action==='syncContentAssetReceive'){
      const {chunk}=payload;
      const expected=resumeOffset+received.reduce((sum,item)=>sum+item.length,0);
      assert.equal(chunk.offset,expected,'接收端只认连续偏移，乱序就要当场报错（说明顺序落盘没守住）');
      const piece=Buffer.from(chunk.data,'base64');
      received.push(piece);
      const nextOffset=expected+piece.length;
      const done=nextOffset>=bytes.length;
      return {nextOffset,done};
    }
    throw Error('没料到的动作 '+action);
  };
  return {
    id,post,call,
    get peak(){return peak;},
    get requested(){return requested;},
    get file(){return Buffer.concat(received);},
  };
}

test('大附件多块并行拉：并发度上去了，落盘顺序仍然连续',async()=>{
  const bytes=Buffer.alloc(CONTENT_ASSET_CHUNK*4+777,7);
  const peer=harness(bytes);
  const started=Date.now();
  const ok=await pullAsset(peer.id,peer.post,peer.call);
  const spent=Date.now()-started;
  assert.equal(ok,true);
  assert.equal(peer.file.length,bytes.length);
  assert.equal(createHash('sha256').update(peer.file).digest('hex'),peer.id,'拼出来的文件要和版本号一致');
  assert.ok(peer.peak>=2,`最大并发只有 ${peer.peak}，还是串行`);
  assert.ok(peer.peak<=ASSET_PARALLEL_CHUNKS,`并发 ${peer.peak} 超过上限 ${ASSET_PARALLEL_CHUNKS}`);
  // 不用墙钟判并行（机器一忙就假红）：峰值并发 >=2 已经证明请求重叠；
  // 「顺序落盘」由上面对收端连续偏移的断言保证。
  assert.ok(spent<5*12*4,`用了 ${spent} ms，慢得离谱（串行大约 ${5*12} ms）`);
  assert.deepEqual(peer.requested.slice(0,1),[0],'第一块仍然是先要的（要拿 size）');
});

test('并发有上限：块再多也不会同时开一堆请求',async()=>{
  const bytes=Buffer.alloc(CONTENT_ASSET_CHUNK*9+1,3);
  const peer=harness(bytes);
  assert.equal(await pullAsset(peer.id,peer.post,peer.call),true);
  assert.ok(peer.peak<=ASSET_PARALLEL_CHUNKS,`并发 ${peer.peak} 超过上限 ${ASSET_PARALLEL_CHUNKS}`);
  assert.deepEqual([...peer.requested].sort((a,b)=>a-b),
    Array.from({length:10},(_,index)=>index*CONTENT_ASSET_CHUNK).slice(0,10),
    '每块的偏移都要正好落在块边界上，且不重不漏');
});

test('断点续传：从半截处接着拉，块边界照样对',async()=>{
  const bytes=Buffer.alloc(CONTENT_ASSET_CHUNK*2+500,9);
  const peer=harness(bytes,{resumeOffset:CONTENT_ASSET_CHUNK});
  assert.equal(await pullAsset(peer.id,peer.post,peer.call),true);
  assert.equal(peer.file.length,bytes.length-CONTENT_ASSET_CHUNK);
  assert.equal(peer.requested[0],CONTENT_ASSET_CHUNK,'续传要从中断处开始要');
});

test('对端那块没了就返回 false，不拼坏文件',async()=>{
  const bytes=Buffer.alloc(CONTENT_ASSET_CHUNK*3+10,5);
  const peer=harness(bytes,{missingAt:CONTENT_ASSET_CHUNK*2});
  assert.equal(await pullAsset(peer.id,peer.post,peer.call),false);
  assert.ok(peer.file.length<bytes.length);
});

test('out-of-order network failures reach the caller and resume at the last written block',async()=>{
  const firstFailure=new Error('connection interrupted');
  const laterFailure=new Error('later request interrupted first');
  const bytes=Buffer.alloc(CONTENT_ASSET_CHUNK*9+513,17);
  const fixture=harness(bytes,{latencyMs:0});
  const requested=[];
  const received=[];
  let offset=0;
  let aborts=0;
  let disconnected=true;
  const post=async(path,payload)=>{
    requested.push(payload.offset);
    if(disconnected&&payload.offset===2*CONTENT_ASSET_CHUNK){
      await wait(25);
      throw firstFailure;
    }
    if(disconnected&&payload.offset>2*CONTENT_ASSET_CHUNK)throw laterFailure;
    return fixture.post(path,payload);
  };
  const call=async(action,payload)=>{
    if(action==='syncContentAssetResume')return {offset};
    if(action==='syncContentAssetAbort'){aborts+=1;return true;}
    assert.equal(action,'syncContentAssetReceive');
    assert.equal(payload.chunk.offset,offset);
    const block=Buffer.from(payload.chunk.data,'base64');
    received.push(block);
    offset+=block.length;
    return {nextOffset:offset,done:offset===bytes.length};
  };
  await assert.rejects(pullAsset(fixture.id,post,call),error=>error===firstFailure);
  assert.equal(aborts,1);
  assert.equal(offset,2*CONTENT_ASSET_CHUNK);
  disconnected=false;
  requested.length=0;
  assert.equal(await pullAsset(fixture.id,post,call),true);
  assert.equal(requested[0],2*CONTENT_ASSET_CHUNK);
  assert.equal(aborts,2);
  assert.equal(createHash('sha256').update(Buffer.concat(received)).digest('hex'),fixture.id);
});
