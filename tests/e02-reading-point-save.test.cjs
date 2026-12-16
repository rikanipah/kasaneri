const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EditorView, EditorState, history, undo, redo, readingPointExtension, addReadingPoint, renameReadingPoint,
  listReadingPoints, normalizeStoredReadingPoints, serializeReadingPoints, OutlineReadingPointController,
  visibleReadingPoints, readingPointsSettingKey, Repository } = require('../dist/storage-test.cjs');
const fs = require('node:fs');
const path = require('node:path');

test('阅读点跨题面和答案区不串号，改写短语、整段删除、撤销和重做均写回，隐藏跳转不写库', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'e02-edit-'));
  let repo = new Repository(dir);
  try {
    const parentId = repo.create({kind:'folder',title:'示例'}).node.id;
    const id = repo.create({parentId,kind:'cloze',title:'同段',content:'同一段落',answer:'同一段落'}).node.id;
    const key = readingPointsSettingKey(id);
    const question = {section:'question',id:'rp-1',name:'题面',ranges:[{start:0,end:4}]};
    let writes = 0;
    const changes = points => {
      writes++;
      repo.setSetting(key,serializeReadingPoints([question,...points.map(p=>({...p,section:'answer'}))]));
    };
    let state = EditorState.create({doc:'同一段落\n同一段落',extensions:[history(),readingPointExtension({visible:false},changes)]});
    const target = {get state(){return state},dispatch(tr){
      const startState=state;
      state=tr.state || state.update(tr).state;
      for(const listener of state.facet(EditorView.updateListener)) listener({startState,state});
    }};
    const stored = () => normalizeStoredReadingPoints(repo.getSetting(key));
    const point = addReadingPoint(target,{from:6,to:8});
    assert.equal(point.name,'同一段落');
    assert.equal(stored().length,2);
    renameReadingPoint(target,point.id,'答案中的第二处');
    target.dispatch({changes:[{from:0,insert:'新增\n'},{from:6,to:8,insert:'修改后'}]});
    const before=stored();
    assert.deepEqual(before[1].ranges,[{start:9,end:12}]);
    assert.equal(before[1].name,'答案中的第二处');
    assert.equal(writes,3);
    const control=new OutlineReadingPointController({set:()=>1,clear:()=>{}});
    control.locate([target],point.id);
    assert.equal(state.selection.main.from,9);
    control.cancelFlash();
    assert.equal(visibleReadingPoints(state).length,0);
    assert.equal(writes,3);
    target.dispatch({changes:{from:8,to:state.doc.length},userEvent:'delete'});
    assert.deepEqual(stored(),[question]);
    assert.ok(undo(target));
    assert.deepEqual(stored(),before);
    assert.ok(redo(target));
    assert.deepEqual(stored(),[question]);
    assert.ok(undo(target));
    assert.equal(listReadingPoints(state).length,1);
    repo.close();
    repo=new Repository(dir);
    assert.deepEqual(stored(),before);
  } finally {
    repo.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
