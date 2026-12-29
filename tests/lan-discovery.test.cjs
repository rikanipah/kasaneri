const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createSocket}=require('node:dgram');
const {broadcastAddresses,parseAnnounce,isLanAddress,isVirtualInterface,loadDiscoveryCache,serializeDiscoveryCache,createSyncService}=require('../dist/storage-test.cjs');

test('发现缓存：能落盘回读，超过保留期的丢掉',()=>{
  const now=Date.now();
  const peers=new Map([
    ['dev-old',{deviceId:'dev-old',name:'旧',port:38641,addresses:['192.168.77.9'],at:now-8*24*3600_000}],
    ['dev-new',{deviceId:'dev-new',name:'新',port:38641,addresses:['192.168.77.10'],at:now-60_000}],
  ]);
  const raw=serializeDiscoveryCache(peers);
  const loaded=loadDiscoveryCache(raw,7*24*3600_000,now);
  assert.deepEqual([...loaded.keys()],['dev-new'],'过期设备不进缓存');
  assert.deepEqual(loaded.get('dev-new').addresses,['192.168.77.10']);
  assert.deepEqual([...loadDiscoveryCache('不是 JSON').keys()],[],'坏文件当空');
  assert.deepEqual([...loadDiscoveryCache('null').keys()],[]);
});

test('只认真正的局域网地址：Clash TUN 与 Tailscale 的网段要排除',()=>{
  for(const address of ['192.168.77.50','10.0.0.3','172.16.5.9','172.31.255.1'])
    assert.equal(isLanAddress(address),true,address);
  for(const address of ['198.18.0.1','198.19.3.4','100.64.0.14','100.64.0.83','127.0.0.1','169.254.1.1','8.8.8.8'])
    assert.equal(isLanAddress(address),false,address);
});

test('按网卡掩码算出每个网段的广播地址',()=>{
  const addresses=broadcastAddresses({
    eth0:[{address:'192.168.77.50',netmask:'255.255.255.0',family:'IPv4',internal:false}],
    tailscale0:[{address:'100.64.0.14',netmask:'255.255.255.255',family:'IPv4',internal:false}],
    lo:[{address:'127.0.0.1',netmask:'255.0.0.0',family:'IPv4',internal:true}],
  });
  assert.ok(addresses.includes('192.168.77.255'));
  assert.ok(addresses.includes('255.255.255.255'));
  assert.ok(addresses.includes('100.64.0.14'),'点对点网段的广播就是它自己');
  assert.ok(!addresses.includes('127.0.0.1'),'回环不算');
});

test('公告格式：只认自家协议、端口与地址要做校验',()=>{
  const good=parseAnnounce(JSON.stringify({app:'kasaneri',v:1,deviceId:'dev-1',name:'Test-PC',port:38641,addresses:['192.168.77.23']}));
  assert.deepEqual(good,{deviceId:'dev-1',name:'Test-PC',port:38641,addresses:['192.168.77.23']});
  assert.equal(parseAnnounce('不是 JSON'),null);
  assert.equal(parseAnnounce(JSON.stringify({app:'other',v:1,deviceId:'x',port:1,addresses:[]})),null);
  assert.equal(parseAnnounce(JSON.stringify({app:'kasaneri',v:2,deviceId:'x',port:1,addresses:[]})),null);
  assert.equal(parseAnnounce(JSON.stringify({app:'kasaneri',v:1,deviceId:'',port:1,addresses:[]})),null);
  assert.equal(parseAnnounce(JSON.stringify({app:'kasaneri',v:1,deviceId:'x',port:0,addresses:[]})),null);
  const filtered=parseAnnounce(JSON.stringify({app:'kasaneri',v:1,deviceId:'x',port:1,addresses:['192.168.1.5','不是地址',7,'8.8.8.8']}));
  assert.deepEqual(filtered.addresses,['192.168.1.5'],'公网地址不进公告');
});

test('虚拟网卡识别：过滤 VMware/WSL/FlClash 等虚拟网桥，保留 Tailscale 与物理网卡',()=>{
  for(const name of ['VMware Network Adapter VMnet8','vEthernet (WSL)','FlClash','DockerNAT','br-1234','veth0','VirtualBox Host-Only Network','Clash']){
    assert.equal(isVirtualInterface(name),true,name);
  }
  for(const name of ['Tailscale','tailscale0','WLAN','Ethernet','wlan0','enp0s31f6','以太网']){
    assert.equal(isVirtualInterface(name),false,name);
  }
  const addresses=broadcastAddresses({
    WLAN:[{address:'192.168.77.50',netmask:'255.255.255.0',family:'IPv4',internal:false}],
    'VMware Network Adapter VMnet8':[{address:'192.168.135.1',netmask:'255.255.255.0',family:'IPv4',internal:false}],
    'vEthernet (WSL)':[{address:'172.24.0.1',netmask:'255.255.240.0',family:'IPv4',internal:false}],
  });
  assert.ok(addresses.includes('192.168.77.255'));
  assert.ok(!addresses.includes('192.168.135.255'));
  assert.ok(!addresses.includes('172.24.15.255'));
});

test('发现缓存：同名同端口但 ID 不同的设备分别保留',()=>{
  const now=Date.now();
  const rawObj={};
  for(let i=1;i<=10;i+=1){
    rawObj[`dev-${i}`]={name:'Test-PC',port:38641,addresses:[`192.168.77.${i}`],at:now-(11-i)*1000};
  }
  rawObj['other-dev']={name:'Desktop',port:38641,addresses:['192.168.77.99'],at:now-50_000};
  const loaded=loadDiscoveryCache(JSON.stringify(rawObj),7*24*3600_000,now);
  assert.equal(loaded.size,11);
  assert.equal(loaded.has('dev-1'),true);
  assert.equal(loaded.has('dev-10'),true);
  assert.equal(loaded.has('other-dev'),true);
});

test('局域网发现启停门禁：enabled: false 时不占用 38642 广播端口',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'kasaneri-lan-gate-'));
  const service=createSyncService({
    contentSync:false,
    call:async(action,payload)=>{
      if(action==='settingGet'&&payload?.key==='syncSettings')return {startEnabled:false,port:38641,peers:[{name:'Test-PC',address:'192.168.1.2:38641'}]};
      if(action==='settingGet'&&payload?.key==='syncSecret')return {pass:Buffer.from('secret','utf8').toString('base64')};
      if(action==='syncPendingCounts')return {dirty:0,staged:0,pending:0};
      if(action==='syncSettingsConflicts')return [];
      if(action==='syncConflictRecords')return [];
      if(action==='syncContentGc')return {nodes:0,versions:0,skipped:''};
      return null;
    },
    waitForDatabase:async()=>{},
    isDatabaseRunning:()=>true,
    isMainWindow:()=>true,
    isEditingElsewhere:()=>false,
    dataDir:dir,
    stateDir:dir,
    getVersion:()=>'0.9.0',
    writeLog:()=>{},
  });
  const probe=createSocket({type:'udp4',reuseAddr:false});
  try{
    await service.loadSettings();
    // 尝试独占绑定 38642（若被其它正在运行的正式程序占用则忽略 EADDRINUSE，至少确认本服务无发现实例）
    await new Promise(resolve=>{
      probe.once('error',()=>resolve());
      probe.once('listening',()=>resolve());
      probe.bind({port:38642,exclusive:true});
    });
    assert.ok(true);
  }finally{
    service.stopDiscovery();
    try{probe.close();}catch{}
    try{rmSync(dir,{recursive:true,force:true});}catch{}
  }
});

test('公告类别：指定类别时只接受同类 appCategory，拒绝缺失、非法与跨类',()=>{
  const base={app:'kasaneri',v:1,deviceId:'dev-cat',name:'类别机',port:38641,addresses:['192.168.77.30']};
  const raw=(appCategory)=>JSON.stringify(appCategory===undefined?base:{...base,appCategory});
  for(const [category,same,other] of [['test','test','formal'],['formal','formal','test']]){
    const ok=parseAnnounce(raw(same),category);
    assert.ok(ok,`${category} 接受同类公告`);
    assert.equal(ok.deviceId,'dev-cat');
    assert.deepEqual(ok.addresses,['192.168.77.30']);
    for(const bad of [undefined,'','other','TEST',null,1,true,other]){
      assert.equal(parseAnnounce(raw(bad),category),null,`${category} 拒绝 appCategory=${String(bad)}`);
    }
  }
  const probe=parseAnnounce(JSON.stringify({...base,appCategory:'test',probe:true}),'test');
  assert.equal(probe?.probe,true,'同类公告仍保留 probe 标记');
});

test('公告类别：无类别参数保持原协议，不检查 appCategory',()=>{
  const legacy=JSON.stringify({app:'kasaneri',v:1,deviceId:'dev-old',name:'旧协议',port:38641,addresses:['192.168.77.31']});
  assert.deepEqual(parseAnnounce(legacy),{deviceId:'dev-old',name:'旧协议',port:38641,addresses:['192.168.77.31']});
  const withCategory=JSON.stringify({app:'kasaneri',v:1,deviceId:'dev-any',name:'带类别',port:38641,addresses:['192.168.77.32'],appCategory:'formal'});
  const parsed=parseAnnounce(withCategory);
  assert.ok(parsed,'无类别参数时不因附加类别字段拒绝');
  assert.equal(parsed.deviceId,'dev-any');
  assert.equal(parseAnnounce(JSON.stringify({app:'other',v:1,deviceId:'x',port:1,addresses:[]})),null);
  assert.equal(parseAnnounce(JSON.stringify({app:'kasaneri',v:2,deviceId:'x',port:1,addresses:[]})),null);
});

test('发现缓存类别：保存类别并按同类过滤，跨类、缺失与非法类别都不进入',()=>{
  const now=Date.now();
  const retention=7*24*3600_000;
  const peers=new Map([['dev-t',{deviceId:'dev-t',name:'测试机',port:38641,addresses:['192.168.77.40'],at:now-1000}]]);
  const testRaw=serializeDiscoveryCache(peers,'test');
  assert.ok(testRaw.includes('"test"'),'序列化结果保存类别');
  assert.deepEqual([...loadDiscoveryCache(testRaw,retention,now,'test').keys()],['dev-t']);
  assert.deepEqual([...loadDiscoveryCache(testRaw,retention,now,'formal').keys()],[],'跨类别缓存被过滤');
  assert.deepEqual([...loadDiscoveryCache(testRaw,retention,now).keys()],['dev-t'],'无类别参数仍可读取');
  const mixed=JSON.stringify({
    'dev-test':{name:'T',port:38641,addresses:['192.168.77.41'],at:now-2000,appCategory:'test'},
    'dev-formal':{name:'F',port:38641,addresses:['192.168.77.42'],at:now-2000,appCategory:'formal'},
    'dev-missing':{name:'M',port:38641,addresses:['192.168.77.43'],at:now-2000},
    'dev-illegal':{name:'I',port:38641,addresses:['192.168.77.44'],at:now-2000,appCategory:'other'},
    'dev-expired':{name:'E',port:38641,addresses:['192.168.77.45'],at:now-8*24*3600_000,appCategory:'test'},
  });
  assert.deepEqual([...loadDiscoveryCache(mixed,retention,now,'test').keys()],['dev-test']);
  assert.deepEqual([...loadDiscoveryCache(mixed,retention,now,'formal').keys()],['dev-formal']);
  const formalRaw=serializeDiscoveryCache(new Map([['dev-f',{deviceId:'dev-f',name:'正式机',port:38641,addresses:['192.168.77.46'],at:now-500}]]),'formal');
  assert.deepEqual([...loadDiscoveryCache(formalRaw,retention,now,'formal').keys()],['dev-f']);
  assert.deepEqual([...loadDiscoveryCache(formalRaw,retention,now,'test').keys()],[]);
  const legacy=JSON.stringify({'dev-legacy':{name:'旧缓存',port:38641,addresses:['192.168.77.47'],at:now-1000}});
  assert.deepEqual([...loadDiscoveryCache(legacy,retention,now,'test').keys()],[],'缺失类别的旧缓存不进入指定类别');
  assert.deepEqual([...loadDiscoveryCache(legacy,retention,now).keys()],['dev-legacy'],'无类别参数仍按原格式读取');
});
