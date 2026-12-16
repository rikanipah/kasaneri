const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

for (const scenario of ['旧周期混入', '同刻连续', '有效重置', '中间已撤销', '旧周期已撤销', '中间快照分叉', '非连续时间']) {
  test('重排与卡片详情核对连续复习事件 ' + scenario, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'history-chain-'));
    const db = new Repository(dir);
    try {
      const now = Date.now() + 60000, at = now - 86400000;
      const service = await StudyService.create(db, () => now);
      const parentId = db.create({kind:'folder',title:'目录'}).node.id;
      await service.hierarchyChanged();
      const id = db.create({kind:'cloze',parentId,title:'检测'}).node.id;
      db.save({id,revision:0,content:'题目',answer:'答案'});
      service.register(id);
      service.setEnabled(id,true);
      const read = () => db.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
      const fresh = JSON.parse(read().state);
      const mature = (reps, time) => ({...fresh, state:2, reps, stability:10, difficulty:5,
        lastReviewAt:new Date(time), dueAt:new Date(now)});
      const first = mature(1, scenario === '同刻连续' ? at : at-200);
      const current = mature(2,at);
      const insert = (name,before,after,undone=false) =>
        db.query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?,?,?,3,'ts-fsrs/6.0.0:FSRS-6',?,?,'{}',?)")
          .run(name,id,after.lastReviewAt.getTime(),JSON.stringify(before),JSON.stringify(after),undone?now:null);
      insert('old',mature(22,at-5000),mature(23,at-4000),scenario==='旧周期已撤销');
      if (scenario!=='旧周期混入') insert('z-first',fresh,first,scenario==='中间已撤销');
      const previous = {...first};
      if (scenario==='中间快照分叉') previous.stability=99;
      if (scenario==='非连续时间') previous.lastReviewAt=new Date(at-300);
      insert('a-last',previous,current);
      db.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(current),now,id);
      service.invalidate();
      const valid = ['同刻连续','有效重置','旧周期已撤销'].includes(scenario);
      const before=read(), info=service.cardInfo({id});
      assert.equal(info.memoryGap,valid?null:'history-gap');
      assert.equal(info.reviewCount,scenario==='旧周期混入'||scenario.includes('已撤销')?2:3);
      assert.equal(service.rescheduleCards(null), valid?1:0);
      if(!valid) assert.deepEqual(read(),before);
    } finally {db.close();rmSync(dir,{recursive:true,force:true});}
  });
}
