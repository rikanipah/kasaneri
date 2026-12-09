const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {dirname,join,resolve}=require('node:path');
const {Repository,ContentJournal}=require('../dist/storage-test.cjs');

test('opening legacy attachments repacks storage, and object-only edits sync',()=>{
  const root=resolve(tmpdir()),directory=resolve(mkdtempSync(join(root,'kasaneri-attachment-object-')));
  assert.equal(dirname(directory),root);
  const repository=new Repository(join(directory,'library'));
  try{
    const journal=new ContentJournal(repository);
    const folder=repository.create({kind:'folder',title:'附件测试'}).node;
    const note=repository.create({kind:'topic',parentId:folder.id,title:'附件'}).node;
    const assetId='d'.repeat(64);
    repository.registerAsset({id:assetId,filename:'source.png',mime:'image/png',size:42,relativePath:'dd/source.png'});
    const syntax='![[asset:'+assetId+'|240]]';
    const old='例子：\n\n'+syntax+'\n\n正文结束。';
    repository.query('UPDATE nodes SET content=? WHERE id=?').run(old,note.id);
    journal.captureDirty();
    const loaded=repository.getNodeForEditor(note.id);
    assert.equal(loaded.revision,note.revision);
    assert.equal(loaded.content,old);
    assert.equal(loaded.documents.content.objects[0].embed.assetId,assetId);
    const read=()=>repository.query('SELECT content,content_objects FROM nodes WHERE id=?').get(note.id);
    assert.equal(read().content,'例子：\n\n\uFFFC\n\n正文结束。');
    assert.equal(JSON.parse(read().content_objects).length,1);
    assert.equal(repository.unusedAssets().total,0);
    assert.equal(journal.captureDirty().length,0,'repacking does not change the peer version');
    const edited=structuredClone(loaded.documents);
    edited.content.objects[0].embed.name='附件名称 [改].png';
    repository.save({id:note.id,revision:note.revision,content:edited.content.text,answer:'',documents:edited});
    assert.equal(JSON.parse(read().content_objects)[0].embed.name,'附件名称 [改].png');
    const version=journal.captureDirty().find(version=>version.nodeId===note.id);
    assert.ok(version,'rename with unchanged body text is synchronized');
    assert.match(version.value.content,/ir-name=/);
    assert.equal(repository.getNodeForEditor(note.id).documents.content.objects[0].embed.name,'附件名称 [改].png');
    assert.equal(repository.unusedAssets().total,0);
  }finally{repository.close();rmSync(directory,{recursive:true,force:true});}
});
