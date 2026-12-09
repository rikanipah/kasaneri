const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,mkdirSync}=require('node:fs'),os=require('node:os');
const {join}=require('node:path');
const {Repository}=require('../dist/storage-test.cjs');
const parentDir=os.tmpdir();mkdirSync(parentDir,{recursive:true});
const repo=()=>new Repository(mkdtempSync(join(parentDir,'db-sc-')));

test('20 版迁移把还停在旧默认值的 Alt+A / Alt+D 翻过来',()=>{
  const db=repo();
  try{
    const dir=db.dataDir;
    db.setSetting('shortcuts',{extract:'Alt+A',cloze:'Alt+S',blank:'Alt+D',search:'Ctrl+P'});
    db.query('PRAGMA user_version=19').run();
    db.close();
    const reopened=new Repository(dir);
    try{
      const saved=reopened.getSetting('shortcuts');
      assert.equal(saved.extract,'Alt+D');
      assert.equal(saved.blank,'Alt+A');
      assert.equal(saved.search,'Ctrl+P','其它键不动');
    }finally{reopened.close();}
  }finally{try{db.close();}catch{}}
});

test('20 版迁移不动用户自己改过的快捷键',()=>{
  const db=repo();
  try{
    const dir=db.dataDir;
    db.setSetting('shortcuts',{extract:'F2',cloze:'Alt+S',blank:'F3'});
    db.query('PRAGMA user_version=19').run();
    db.close();
    const reopened=new Repository(dir);
    try{
      const saved=reopened.getSetting('shortcuts');
      assert.equal(saved.extract,'F2');
      assert.equal(saved.blank,'F3');
    }finally{reopened.close();}
  }finally{try{db.close();}catch{}}
});
