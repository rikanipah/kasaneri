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
    const cut = +Date.UTC(2026, 0, 1, 4);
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
    for (const [i, at] of [cut - 1, cut, +Date.UTC(2026, 0, 2, 4)].entries()) {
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

test('07-03 空牌组与全库统计、评价与撤销前后日历/分布核对及单趟共享查询次数', async () => {
  const root = mkdtempSync(join(tmpdir(), 'study-cal-0703-'));
  const db = new Repository(root);
  try {
    const cut = +Date.UTC(2026, 0, 1, 4);
    let now = cut + 120000;
    const service = await StudyService.create(db, () => now);
    const cfg = service.config();
    await service.saveConfig({ settings: { ...cfg.settings, dayStartHour: 4 }, shortcuts: cfg.shortcuts });

    const rootFolder = db.ensureDefaultFolder();
    const emptyDeck = db.zones.createContainer('review', '空牌组', null);
    const workDeck = db.zones.createContainer('review', '有效牌组', null);
    await service.hierarchyChanged();

    // 1) 空牌组统计：全部桶为空、均值为 null，且零多余扫描
    const emptyStats = service.statistics({ folderId: emptyDeck, span: 'all' });
    assert.equal(emptyStats.studyToday, '2026-01-01');
    assert.deepEqual(emptyStats.calendar, {});
    assert.equal(emptyStats.cardCounts.excludingInactive.total, 0);
    assert.equal(emptyStats.todayDetail.answerCount, 0);
    assert.equal(emptyStats.retrievability.average, null);

    // 2) 真实评价与撤销前后对照日历、今日详情、真实保留率与复习次数
    const cardId = db.create({ kind: 'cloze', parentId: rootFolder, title: 'C1', content: 'Q', answer: 'A' }).node.id;
    service.register(cardId);
    service.setEnabled(cardId, true);
    db.zones.moveCards('review', [cardId], workDeck);
    await service.hierarchyChanged();

    const started = service.startDeck(workDeck, 'review');
    assert.equal(started.item.id, cardId);
    service.grade({
      sessionId: started.sessionId,
      token: started.item.token,
      revision: started.item.revision,
      rating: 3,
    });
    const afterGrade = service.statistics({ folderId: null, span: 'all' });
    assert.equal(afterGrade.calendar['2026-01-01'], 1);
    assert.equal(afterGrade.todayDetail.answerCount, 1);
    assert.equal(afterGrade.todayDetail.correctCount, 1);
    assert.equal(afterGrade.studiedDays, 1);

    service.undo(undefined, started.sessionId);
    const afterUndo = service.statistics({ folderId: null, span: 'all' });
    assert.deepEqual(afterUndo.calendar, {});
    assert.equal(afterUndo.todayDetail.answerCount, 0);
    assert.equal(afterUndo.reviews.count['0'], undefined);
    assert.equal(afterUndo.studiedDays, 0);

    // 3) 校验共享单趟扫描 SQL 次数：首次冷统计卡片快照与历史分桶各扫描 1 次，无改动热重开命中缓存 0 次扫描
    const sqlLog = [];
    const origQuery = db.query.bind(db);
    db.query = (sql, ...rest) => {
      sqlLog.push(String(sql));
      return origQuery(sql, ...rest);
    };
    try {
      service.statistics({ folderId: null, span: 'year' });
      const cardScanCount = sqlLog.filter(s => s.includes('AS finalIntervalDays') && s.includes("n.kind='cloze'")).length;
      const revBucketCount = sqlLog.filter(s => s.includes('FROM review_log l') && s.includes('GROUP BY bucket')).length;
      assert.equal(cardScanCount, 1, '冷统计卡片快照只允许扫描一次 SQL');
      assert.equal(revBucketCount, 1, '冷统计历史复习桶只允许扫描一次 SQL');

      sqlLog.length = 0;
      service.statistics({ folderId: null, span: 'year' });
      const warmCardScanCount = sqlLog.filter(s => s.includes('AS finalIntervalDays') && s.includes("n.kind='cloze'")).length;
      const warmRevBucketCount = sqlLog.filter(s => s.includes('FROM review_log l') && s.includes('GROUP BY bucket')).length;
      assert.equal(warmCardScanCount, 0, '无改动热重开统计应命中缓存（卡片快照 0 次 SQL）');
      assert.equal(warmRevBucketCount, 0, '无改动热重开统计应命中缓存（历史复习桶 0 次 SQL）');
    } finally {
      db.query = origQuery;
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
