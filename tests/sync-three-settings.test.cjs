const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {join,resolve}=require('node:path');
const {tmpdir}=require('node:os');
const {Repository,StudyService,migrateNodePriorityV48}=require(resolve('dist/storage-test.cjs'));
async function three(t){
  const root=mkdtempSync(join(tmpdir(),'settings-group-')),open=new Set();
  t.after(()=>{for(const db of open)db.close();rmSync(root,{recursive:true,force:true});});
  async function make(label){
    const path=join(root,label);
    const seed=new Repository(path);
    try{migrateNodePriorityV48(seed);}finally{seed.close();}
    const device={};
    device.reopen=async()=>{
      if(device.db){device.db.close();open.delete(device.db);}
      const db=device.db=new Repository(path);
      open.add(db);
      db.localSettingsDeviceId(label);
      const service=await StudyService.create(db);
      device.save=async n=>{
        await service.reloadSettings(false);
        const cfg=service.config();
        await service.saveConfig({...cfg,settings:{...cfg.settings,newPerDay:n}});
      };
      device.quota=()=>db.getSetting('studySettings').newPerDay;
      device.pending=()=>db.listSettingsConflicts().filter(row=>row.key==='newPerDay');
      device.values=()=>device.pending().map(item=>item.remote.value).sort((a,b)=>a-b);
      device.send=to=>to.db.receiveSyncedSettings(db.exportSyncedSettings(label),label);
      device.choose=(item,choice)=>db.resolveSettingsConflict(item.choiceKey,choice);
    };
    await device.reopen();
    return device;
  }
  return [await make('A'),await make('B'),await make('C')];
}

for(const mode of ['原样回传','同值独立编辑','丙承接甲后修改','第三方独立值']){
  test('全局冲突不因第三台设备丢失 · '+mode,async t=>{
    const [a,b,c]=await three(t);
    await a.save(12);await b.save(25);
    if(mode==='原样回传'||mode==='丙承接甲后修改')a.send(c);
    if(mode==='同值独立编辑')await c.save(12);
    if(mode==='丙承接甲后修改')await c.save(18);
    if(mode==='第三方独立值')await c.save(32);
    b.send(a);
    const [preview]=a.pending();
    const old=a.db.getSetting('settingsSyncConflict:newPerDay');
    assert.equal(old.alternatives,undefined);
    await a.reopen();
    assert.deepEqual(a.values(),[25]);
    const expected=mode==='丙承接甲后修改'?[18,25]:mode==='第三方独立值'?[25,32]:[25];
    c.send(a);b.send(a);c.send(a);
    assert.deepEqual(a.values(),expected);
    assert.equal(a.quota(),12);
    assert.equal(a.db.exportSyncedSettings().find(s=>s.key==='newPerDay').value,12);
    if(expected.length>1){
      assert.throws(()=>a.choose(preview,'remote'));
      assert.throws(()=>a.db.resolveSettingsConflict('newPerDay','remote'));
    }
    await a.reopen();
    assert.deepEqual(a.values(),expected);
    const version=a.choose(a.pending().find(item=>item.remote.value===25),'remote');
    assert.ok(version.ancestors.length>=expected.length+1);
    assert.equal(a.quota(),25);
    a.send(b);a.send(c);b.send(a);c.send(a);
    for(const d of [a,b,c]){
      assert.equal(d.quota(),25);
      assert.deepEqual(d.values(),[]);
    }
  });
}

test('独立分支按因果顺序替换，迟到旧版本不能挤掉新候选',async t=>{
  const [a,b,c]=await three(t);
  await a.save(12);await b.save(25);await c.save(32);
  const oldB=b.db.exportSyncedSettings();
  c.send(a);b.send(a);
  const preview=a.pending().find(item=>item.remote.value===32);
  await b.save(27);b.send(a);
  a.db.receiveSyncedSettings(oldB,'B');
  assert.deepEqual(a.values(),[27,32]);
  assert.throws(()=>a.choose(preview,'local'));
  a.choose(a.pending()[0],'local');
  a.send(c);a.send(b);
  for(const d of [a,b,c])assert.equal(d.quota(),12);
});

test('同一组三端相反决定再次相遇，保留各自的结果并重新提示',async t=>{
  const [a,b,c]=await three(t);
  await a.save(12);await b.save(25);await c.save(32);
  b.send(a);c.send(a);a.send(b);c.send(b);
  a.choose(a.pending()[0],'local');
  b.choose(b.pending()[0],'local');
  a.send(b);b.send(a);
  assert.equal(a.quota(),12);assert.deepEqual(a.values(),[25]);
  assert.equal(b.quota(),25);assert.deepEqual(b.values(),[12]);
});

for(const side of ['本机','对端'])test(side+'改为同值仅移除对应候选，重复回传不换行',async t=>{
  const [a,b,c]=await three(t);
  await a.save(12);await b.save(25);await c.save(32);
  const old=b.db.exportSyncedSettings();
  b.send(a);c.send(a);
  const before=a.pending();
  b.send(a);
  assert.deepEqual(a.pending(),before);
  if(side==='本机')await a.save(25);
  else {await b.save(12);b.send(a);}
  assert.deepEqual(a.values(),[32]);
  assert.equal(a.quota(),side==='本机'?25:12);
  assert.throws(()=>a.choose(before.find(v=>v.remote.value===25),'remote'));
  await a.reopen();
  a.db.receiveSyncedSettings(old,'B');
  assert.deepEqual(a.values(),[32]);
  a.choose(a.pending()[0],'remote');
  a.send(b);a.send(c);
  for(const d of [a,b,c]){
    assert.deepEqual(d.values(),[]);
    assert.equal(d.quota(),32);
  }
});
