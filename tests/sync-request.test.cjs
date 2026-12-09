const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {test}=require('node:test');
const {createSyncRequestVerifier,signedSyncHeaders,syncToken}=require('../dist/storage-test.cjs');

test('桌面请求验证拒绝篡改、过期和跨重启重放，兼容原协议',()=>{
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  const database=join(mkdtempSync(join(root,'sync-request-')),'requests.sqlite');
  const now=Date.now(),secret='isolated-test',method='POST',path='/sync/push',body='{"ops":[]}';
  const verify=createSyncRequestVerifier(database,()=>now);
  const headers=signedSyncHeaders(secret,method,path,body,now);
  assert.equal(verify(headers,secret,method,path,'{}'),401);
  assert.equal(verify({...headers,'x-sync-time':String(now+1)},secret,method,path,body),401);
  assert.equal(verify(headers,secret,method,path,body),0);
  assert.equal(verify(headers,secret,method,path,body),409);
  assert.equal(createSyncRequestVerifier(database,()=>now)(headers,secret,method,path,body),409);
  for(const timestamp of [now-120001,now+120001]){
    assert.equal(verify(signedSyncHeaders(secret,method,path,body,timestamp),secret,method,path,body),408);
  }
  assert.equal(verify(signedSyncHeaders(secret,method,path,body,now),secret,method,path,body),0);
  assert.equal(verify({'x-sync-token':syncToken(secret,method,path,body)},secret,method,path,body),0);
  assert.equal(verify({},secret,method,path,body),401);
});
