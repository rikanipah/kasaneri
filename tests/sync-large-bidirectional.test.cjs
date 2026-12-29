// 只用回环 HTTP 和合成库；真实设备和正式库不进入本验收。
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const { join } = require('node:path');
const { pair, localOnly, save } = require('./sync-joint-fixture.cjs');

async function settle(a, b) {
  for (const peer of [a,b,a,b]) {
    const {status} = await peer.now();
    assert.equal(status.okPeers,1,JSON.stringify(status.peers));
  }
}

function snapshot(peer) {
  const {libraryDir} = peer.paths(peer.current());
  const db = new DatabaseSync(join(libraryDir,'library.sqlite'),{readOnly:true});
  try {
    const read = sql => db.prepare(sql).all();
    const assets = read('SELECT id,relative_path FROM assets ORDER BY id').map(row => {
      const file = join(libraryDir,'assets',row.relative_path);
      return [row.id,require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
    });
    return {assets, cards:read('SELECT id,parent_id,kind,title,content,answer FROM nodes WHERE deleted_at IS NULL ORDER BY id'),
      tags:read('SELECT node_id,tag FROM node_tags ORDER BY node_id,tag'),
      reviews:read('SELECT node_id,stage,due_at,reps,lapses,enabled,state FROM review_cards ORDER BY node_id')};
  } finally {db.close();}
}

test('回环双库离线分别新增、交叉修改、重启重放与反向冲突裁决', {timeout:120000},async t=>{
  localOnly(t.mock);
  const p=await pair(128);
  const {a,b,root}=p;
  try {
    await settle(a,b);
    await a.manage('pause'); await b.manage('pause');
    let session=await a.request('reviewStart',{mode:'cards'});
    for(let i=0;i<128;i++) {
      assert.ok(session.item);
      session=await a.request('reviewGrade',{sessionId:session.sessionId,token:session.item.token,revision:session.item.revision,rating:3});
    }
    async function add(peer,title) {
      const {node}=await peer.request('create',{parentId:'10',kind:'topic',title});
      const path=join(root,title+'.mp3');
      fs.writeFileSync(path,Buffer.alloc(524361,title.charCodeAt(0)));
      const asset=await peer.request('importAsset',{path});
      const content=title+'\n![[asset:'+asset.id+'|400]]';
      await peer.request('save',{id:node.id,revision:node.revision,content,answer:''});
      return {id:node.id,content,asset:asset.id};
    }
    const left=await add(a,'A新增'), right=await add(b,'B新增');
    await a.manage('resume'); await b.manage('resume'); await settle(a,b);
    for(const peer of [a,b]) for(const item of [left,right]) {
      assert.equal((await peer.request('get',{id:item.id})).content,item.content);
    }
    await a.manage('pause'); await b.manage('pause');
    for(const [peer,item] of [[a,right],[b,left]]) {
      const row=await peer.request('get',{id:item.id});
      await peer.request('save',{id:row.id,revision:row.revision,content:'交叉修改'+item.content,answer:''});
    }
    await save(a,'左端保留'); await save(b,'右端分支');
    await a.manage('resume'); await b.manage('resume'); await settle(a,b);
    const conflict=await b.main('conflicts');assert.equal(conflict.count,1);
    const item=conflict.items[0];assert.equal(item.nodeId,'20');
    const chosen=item.versions.find(v=>v.value.content==='左端保留');assert.ok(chosen);
    assert.equal((await b.main('choose-content','20',item.versions.map(v=>v.id),chosen.id)).status,'applied');
    await settle(a,b);
    function history(peer) {
      const db=new DatabaseSync(join(peer.paths(peer.current()).libraryDir,'history.sqlite'),{readOnly:true});
      try {return db.prepare('SELECT event_id,node_id,rating,reviewed_at,undone_at,after_state FROM review_log ORDER BY event_id').all();}
      finally {db.close();}
    }
    const expectedHistory=history(a);
    assert.equal(new Set(expectedHistory.map(x=>x.event_id)).size,128);
    const expected=snapshot(a);
    assert.deepEqual(expected.assets,[left.asset,right.asset].sort().map(id=>[id,id]));
    await a.stop(); await b.stop(); await a.start(); await b.start(); await settle(a,b);
    for(const peer of [a,b]) {
      assert.equal((await peer.main('conflicts')).count,0);
      assert.equal((await peer.get()).content,'左端保留');
      for(const row of [left,right]) assert.equal((await peer.request('get',{id:row.id})).content,'交叉修改'+row.content);
      assert.deepEqual(history(peer),expectedHistory);
      assert.deepEqual(snapshot(peer),expected);
    }
  } finally {await p.close();}
});
