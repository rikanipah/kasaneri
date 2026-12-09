const {test}=require('node:test');
const assert=require('node:assert/strict');
const {mkdirSync,mkdtempSync}=require('node:fs'),os=require('node:os');
const {resolve,join}=require('node:path');
const {randomUUID}=require('node:crypto');
const {
  Repository,StudyService,assetEmbeds,parseAssetEmbed,formatAssetEmbed,saveImageOcclusion,undoImageOcclusion,
}=require('../dist/storage-test.cjs');

test('同一张图的框分别生成检测卡，原图定位、原子撤销和复习历史保持正确',async()=>{
  const root=os.tmpdir();mkdirSync(root,{recursive:true});
  const db=new Repository(mkdtempSync(join(root,'occlusion-')));
  try{
    const asset='a'.repeat(64);
    db.registerAsset({id:asset,filename:'示意图.png',mime:'image/png',size:1,relativePath:'assets/'+asset+'.png'});
    const topic=db.create({kind:'topic',parentId:db.ensureDefaultFolder(),title:'图示'}).node;
    const plain='![[asset:'+asset+'|420]]',body=plain+'\n\n这里考第二张图\n\n'+plain;
    db.save({id:topic.id,revision:topic.revision,content:body,answer:''});
    const study=await StudyService.create(db),register=id=>study.register(id);
    const boxes=[
      {id:randomUUID(),x:0.1,y:0.2,width:0.3,height:0.2},
      {id:randomUUID(),x:0.6,y:0.5,width:0.25,height:0.4},
    ];
    const edit=(next,revision=db.getNode(topic.id).revision)=>{
      const source=db.getNode(topic.id);
      const at=[...source.content.matchAll(assetEmbeds)][1];
      return saveImageOcclusion(db,{id:topic.id,section:'question',from:at.index,token:at[0],revision,boxes:next},register);
    };
    const first=edit(boxes);
    assert.equal(first.created.length,2);
    const source=db.getNode(topic.id),embeds=[...source.content.matchAll(assetEmbeds)];
    assert.equal(embeds[0][0],plain);
    assert.deepEqual(parseAssetEmbed(embeds[1][0]).boxes,boxes);
    for(const [index,id] of first.created.entries()){
      const card=db.getNode(id);
      assert.equal(card.kind,'cloze');
      assert.equal(card.parentId,topic.id);
      assert.equal(card.anchor.quote,boxes[index].id);
      assert.deepEqual(parseAssetEmbed(card.content).mask,boxes[index]);
      assert.equal(study.nodeState(id).pushEnabled,true);
      assert.equal(study.nodeState(id).reviewEnabled,false);
    }
    assert.deepEqual(edit(boxes),{changes:[],created:[]});
    const last=db.getNode(first.created[1]);
    db.save({...last,answer:'额外说明'});
    assert.throws(()=>undoImageOcclusion(db,first),/先撤销正文编辑/);
    assert.equal(db.getNode(topic.id).content,source.content);
    assert.ok(db.getNode(first.created[0]));
    db.save({...db.getNode(last.id),answer:''});
    undoImageOcclusion(db,first);
    assert.equal(db.getNode(topic.id).content,body);
    assert.ok(first.created.every(id=>db.getNode(id)===null));

    const created=edit(boxes).created;
    const tested=created[0],card=db.getNode(tested);
    const image=formatAssetEmbed({...parseAssetEmbed(card.content),display:'260'});
    db.save({...card,content:'附加题面\n\n'+image,answer:''});
    study.setEnabled(tested,true);
    const {sessionId,item}=study.start();
    assert.equal(item.id,tested);
    study.grade({sessionId,token:item.token,revision:item.revision,rating:3});
    const before=study.cardInfo({id:tested});
    const moved={...boxes[0],x:0.2,width:0.4},next=[moved,boxes[1]];
    assert.throws(()=>edit(next,source.revision),/已变化/);
    const changed=edit(next);
    assert.equal(changed.created.length,0);
    const updated=db.getNode(tested);
    const {mask,display}=parseAssetEmbed([...updated.content.matchAll(assetEmbeds)][0][0]);
    assert.equal(display,'260');assert.deepEqual(mask,moved);
    assert.ok(updated.content.startsWith('附加题面\n\n'));
    const after=study.cardInfo({id:tested});
    assert.equal(after.dueAt,before.dueAt);assert.deepEqual(after.history,before.history);
    undoImageOcclusion(db,changed);
    assert.equal(db.getNode(tested).content,'附加题面\n\n'+image);

    db.remove(created[1]);
    const regenerated=edit(boxes);
    assert.equal(regenerated.created.length,1);
    assert.notEqual(regenerated.created[0],created[1]);
    assert.deepEqual(parseAssetEmbed(db.getNode(regenerated.created[0]).content).mask,boxes[1]);
    const removed=edit([boxes[0]]);
    assert.equal(removed.created.length,0);
    assert.ok(db.getNode(regenerated.created[0]),'从原图移除框保留检测卡');
  }finally{db.close();}
});


test('检测卡生成的图片遮挡子卡不带锚点，修改遮挡框时沿用原子卡',()=>{
  const db=new Repository(mkdtempSync(join(os.tmpdir(),'occlusion-child-')));
  try{
    const id='a'.repeat(64);
    db.registerAsset({id,filename:'示意图.png',mime:'image/png',size:1,relativePath:'assets/'+id+'.png'});
    const plain='![[asset:'+id+'|420]]';
    const parent=db.create({kind:'cloze',parentId:db.ensureDefaultFolder(),content:plain}).node;
    const box={id:randomUUID(),x:0.1,y:0.2,width:0.3,height:0.2};
    const edit=boxes=>{
      const source=db.getNode(parent.id);
      return saveImageOcclusion(db,{id:source.id,section:'question',from:0,token:source.content,revision:source.revision,boxes},()=>{});
    };
    const first=edit([box]);
    assert.equal(first.created.length,1);
    const [childId]=first.created;
    assert.equal(db.getNode(childId).anchor,null);
    assert.equal(db.getNode(childId).parentId,parent.id);
    const moved={...box,x:0.2};
    const changed=edit([moved]);
    assert.deepEqual(changed.created,[]);
    assert.deepEqual(parseAssetEmbed(db.getNode(childId).content).mask,moved);
    undoImageOcclusion(db,changed);
    assert.deepEqual(parseAssetEmbed(db.getNode(childId).content).mask,box);
  }finally{db.close();}
});
