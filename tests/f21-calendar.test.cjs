/** 双日历与预测按本地学习日分桶，日切前的活动和积压不能被挪到今日。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

test('跨年四点日切，双日历排除撤销，预测分开保留昨日、今日和明日', async () => {
  const root = mkdtempSync(join(tmpdir(), 'study-cal-'));
  const db = new Repository(root);
  try {
    const cut = +new Date(2026, 0, 1, 4);
    let now = cut - 1;
    const service = await StudyService.create(db, () => now);
    const cfg = service.config();
    await service.saveConfig({ settings: { ...cfg.settings, dayStartHour: 4 }, shortcuts: cfg.shortcuts });
    const parentId = db.create({ kind: 'folder', title: '日历' }).node.id;
    await service.hierarchyChanged();
    const opts = { folderId: parentId, span: 'all' };
    const review = () => service.statistics(opts);
    const reading = () => service.readingStatistics(opts);
    assert.equal(review().studyToday, '2025-12-31');
    assert.equal(reading().studyToday, '2025-12-31');
    now = cut + 60000;
    const create = (kind, title) => {
      const { id } = db.create({ kind, parentId, title }).node;
      db.save({ id, revision: 0, content: title, answer: '答' });
      service.register(id);
      return id;
    };
    for (const [i, at] of [cut - 1, cut, +new Date(2026, 0, 2, 4)].entries()) {
      const topic = create('topic', '待办' + i), card = create('cloze', '复习' + i);
      db.query('UPDATE reading_state SET enabled=1,due_at=?,buried_until=0 WHERE node_id=?').run(at, topic);
      db.query('UPDATE review_cards SET enabled=1,stage=2,due_at=?,buried_until=0 WHERE node_id=?').run(at, card);
      db.query("INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES(?,?,?,'read','{}','{}',?)")
        .run('r'+i,topic,Math.min(cut,at),i===2?now:null);
      db.query("INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?,?,?,3,'ts-fsrs/6.0.0:FSRS-6','{}','{}','{}',?)")
        .run('c'+i,card,Math.min(cut,at),i===2?now:null);
    }
    service.invalidate();
    const a = review(), b = reading();
    for (const data of [a,b]) {
      assert.equal(data.studyToday,'2026-01-01');
      assert.deepEqual(data.calendar,{'2025-12-31':1,'2026-01-01':1});
      assert.deepEqual(data.forecast.map(({day,count})=>[day,count]),[['2025-12-31',1],['2026-01-01',1],['2026-01-02',1]]);
    }
    assert.deepEqual(a.futureDue.days,{'-1':1,'0':1,'1':1});
    assert.equal(a.futureDue.haveBacklog,true);
    assert.equal(a.todayDetail.answerCount,1);
    assert.equal(b.todayDetail.actionCount,1);
    assert.equal(b.studiedDays,2);
  } finally {
    db.close();
    rmSync(root,{recursive:true,force:true});
  }
});
