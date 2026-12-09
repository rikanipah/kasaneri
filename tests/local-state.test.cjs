const assert=require('node:assert/strict');
const {test}=require('node:test');
const {mkdtempSync,mkdirSync,readFileSync,writeFileSync}=require('node:fs'),os=require('node:os');
const {join,resolve}=require('node:path');
const {LocalUiState}=require('../dist/storage-test.cjs');

function folder(){
  const root=os.tmpdir();
  mkdirSync(root,{recursive:true});
  return mkdtempSync(join(root,'ui-state-'));
}

test('本机界面状态存在 state/ui-state.json，重开后仍是这台机器的卡片',()=>{
  const dir=folder();
  const first=new LocalUiState(dir);
  assert.equal(first.get('lastNode'),null);
  first.set('lastNode','sample-root');
  first.set('sidebarWidth',320);
  const file=JSON.parse(readFileSync(join(dir,'ui-state.json'),'utf8'));
  assert.deepEqual(file,{lastNode:'sample-root',sidebarWidth:320});
  // 重新打开（模拟重启）：值还在，可更新，互不影响
  const second=new LocalUiState(dir);
  assert.equal(second.get('lastNode'),'sample-root');
  assert.equal(second.get('sidebarWidth'),320);
  second.set('lastNode',null);
  assert.equal(new LocalUiState(dir).get('lastNode'),null);
  // 坏文件不挡住启动
  writeFileSync(join(dir,'ui-state.json'),'{坏的','utf8');
  assert.equal(new LocalUiState(dir).get('lastNode'),null);
});
