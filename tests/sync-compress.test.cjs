const assert=require('node:assert/strict');
const {once}=require('node:events');
const {createHash}=require('node:crypto');
const {request}=require('node:http');
const {test}=require('node:test');
const {gunzipSync}=require('node:zlib');
const {createSyncHttpServer,createSyncRequestVerifier,signedSyncHeaders,syncPeerPost}=require('../dist/storage-test.cjs');

const secret='compress-test';
const path='/sync/content/ids';

// 造一页真实长度的索引：5000 个 64 位十六进制版本号（真实库里就是这么多）
const ENTRIES=5000;
const entries=Array.from({length:ENTRIES},(_,index)=>({
  id:createHash('sha256').update('version-'+index).digest('hex'),
  seq:index+1,
}));

function startServer(){
  const server=createSyncHttpServer({
    contentSync:true,passphrase:()=>secret,verify:createSyncRequestVerifier(':memory:'),
    waitForDatabase:async()=>{},
    call:async action=>action==='syncContentList'
      ?{entries,more:false,lastSeq:ENTRIES,indexId:'test-index'}
      :{},
    getVersion:()=>'test',deviceId:'peer',async promoteLegacyDecisions(){},async writeConflicts(){},onError(){},
  });
  return server;
}

/** 原样拿响应字节（不解压），用来量压缩前后的体积。 */
function postRaw(port,body,encoding){
  const headers={...signedSyncHeaders(secret,'POST',path,body),'content-type':'application/json',
    'content-length':String(Buffer.byteLength(body))};
  if(encoding)headers['accept-encoding']=encoding;
  return new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port,path,method:'POST',headers},res=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,raw:Buffer.concat(chunks)}));
    });
    req.on('error',reject);
    req.end(body);
  });
}

test('内容版本索引按 gzip 发，客户端照样读得懂',async t=>{
  const server=startServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port=server.address().port;
  const body=JSON.stringify({since:0});
  try{
    const plain=await postRaw(port,body,'identity');
    assert.equal(plain.status,200);
    assert.equal(plain.headers['content-encoding'],undefined,'没声明 gzip 就不该压');
    const plainJson=JSON.parse(plain.raw.toString('utf8'));
    assert.equal(plainJson.entries.length,ENTRIES);

    const packed=await postRaw(port,body,'gzip');
    assert.equal(packed.status,200);
    assert.equal(packed.headers['content-encoding'],'gzip');
    assert.equal(Number(packed.headers['content-length']),packed.raw.length,'content-length 要是压缩后的字节数');
    // 版本号是 sha256 十六进制（随机、压不动），gzip 只能靠「每字符 4 bit → 约 2:1」；
    // 实测 5000 条约 42 万字节 → 19.7 万字节。要更小只能换二进制（下限 5000×32 = 16 万字节），不值得改协议。
    assert.ok(packed.raw.length*2<plain.raw.length,
      `压缩后 ${packed.raw.length} 字节 / 原始 ${plain.raw.length} 字节，没到 2:1`);
    const packedJson=JSON.parse(gunzipSync(packed.raw).toString('utf8'));
    assert.deepEqual(packedJson,plainJson,'压缩前后内容必须一致');

    // 真正的客户端（fetch/undici）自己解压，读到的还是同一份
    const viaClient=await syncPeerPost('127.0.0.1:'+port,secret)('/sync/content/ids',{since:0});
    assert.equal(viaClient.entries.length,ENTRIES);
    assert.equal(viaClient.entries[ENTRIES-1].id,entries[ENTRIES-1].id);

    // 走 t.diagnostic 而不是 console.log：子进程里 console.log 会和测试运行器的消息流抢同一个
    // stdout，高并发下把序列化消息截断，运行器报 cloned data 反序列化失败。
    t.diagnostic(`索引页：原始 ${plain.raw.length} 字节 → gzip ${packed.raw.length} 字节`+
      `（${(100-packed.raw.length*100/plain.raw.length).toFixed(1)}% 省下来）`);
  }finally{
    // undici 的 keep-alive 连接会拖着进程不退出，跑全量时测试进程被硬收尾，
    // 运行器读到的最后一段消息就截断了（报 cloned data 反序列化失败）。先掐连接再关。
    server.closeAllConnections?.();
    await new Promise(resolve=>server.close(resolve));
  }
});
