const test=require('node:test');
const assert=require('node:assert/strict');
const {validateContentVersion,makeContentVersion}=require('../dist/storage-test.cjs');

const base={
  kind:'material',parentId:null,sourceId:'node-source',title:'摘录',content:'正文',answer:'',
  position:1,priority:null,
};

test('三种高亮的锚点都能通过内容版本校验（主题锚点曾导致整轮同步失败）',()=>{
  for(const highlight of ['extract','cloze','topic']){
    const version=makeContentVersion('node-child',[],{
      ...base,
      anchor:{quote:'正文',prefix:'',suffix:'',start:0,section:'question',highlight},
    });
    assert.doesNotThrow(()=>validateContentVersion(version),highlight+' 锚点应当合法');
  }
});

test('未知的高亮类型仍然拒绝',()=>{
  const version=makeContentVersion('node-child',[],{
    ...base,
    anchor:{quote:'正文',prefix:'',suffix:'',start:0,section:'question',highlight:'unknown'},
  });
  assert.throws(()=>validateContentVersion(version),/锚点/);
});
