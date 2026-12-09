// 先修阻塞集合的规模测试：批量查询必须与「逐卡查」得出完全相同的集合，且 SQL 次数固定。
// 800 条边时旧实现要跑 1,334 次 SQL（每个父卡 3 条），现在是 2 条：边一次、父卡状态一次。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { Repository, CardDependencies } = require('../dist/storage-test.cjs');

const DAY = 86400000;

function library() {
  return join(mkdtempSync(join(os.tmpdir(), 'prereq-scale-')), 'library');
}

function seed(db) {
  const folder = db.create({ kind: 'folder', title: '牌组' }).node;
  const now = Date.now();
  const add = (kind, title) => db.create({ kind, parentId: folder.id, title, content: '正文', answer: '答案' }).node.id;
  const ids = { mastered: [], fresh: [], topic: [], material: [] };
  // 复习锁达标：stage=2、已评过、间隔 10 天、due 在未来
  for (let index = 0; index < 20; index++) {
    const id = add('cloze', '复习达标' + index);
    db.query("INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage) VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6',?,?,1,0,?,2)")
      .run(id, JSON.stringify({ lastReviewAt: new Date(now - DAY).toISOString(), scheduledDays: 10, reps: 6 }), now + 10 * DAY, new Date(now).toISOString());
    db.query("INSERT INTO reading_state(node_id,enabled,interval_ms,reps,due_at,reading_position) VALUES(?,0,0,0,0,0)").run(id);
    ids.mastered.push(id);
  }
  // 复习锁未达标：stage=0
  for (let index = 0; index < 20; index++) {
    const id = add('cloze', '还没复习' + index);
    db.query("INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage) VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6','{}',?,1,0,?,0)")
      .run(id, now, new Date(now).toISOString());
    db.query("INSERT INTO reading_state(node_id,enabled,interval_ms,reps,due_at,reading_position) VALUES(?,0,0,0,0,0)").run(id);
    ids.fresh.push(id);
  }
  // 主题卡：阅读锁达标
  for (let index = 0; index < 10; index++) {
    const id = add('topic', '主题达标' + index);
    db.query("INSERT INTO reading_state(node_id,enabled,interval_ms,reps,due_at,reading_position) VALUES(?,1,?,1,?,0)")
      .run(id, 10 * DAY, now + 10 * DAY);
    ids.topic.push(id);
  }
  // 提取卡：阅读锁只有 1 天，不达标
  for (let index = 0; index < 10; index++) {
    const id = add('material', '提取不足' + index);
    db.query("INSERT INTO reading_state(node_id,enabled,interval_ms,reps,due_at,reading_position) VALUES(?,1,?,1,?,0)")
      .run(id, DAY, now + DAY);
    ids.material.push(id);
  }
  return { folder, ids };
}

test('500 条先修边：blocked() 只跑 2 条 SQL，结果与逐卡判定完全一致', () => {
  const db = new Repository(library());
  try {
    const { folder, ids } = seed(db);
    const parents = [...ids.mastered, ...ids.fresh];
    const dependents = [];
    for (let index = 0; index < 40; index++) dependents.push(db.create({ kind: 'cloze', parentId: folder.id, title: '下游' + index, content: '正文', answer: '答案' }).node.id);
    // 500 条边：每个父卡挂到全部 40 个下游里的一段，故意让不同父卡覆盖不同下游
    let edges = 0;
    for (let index = 0; index < parents.length; index++) {
      for (let offset = 0; offset < 13; offset++) {
        const dependent = dependents[(index * 7 + offset) % dependents.length];
        if (dependent === parents[index]) continue;
        db.query("INSERT OR IGNORE INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,'require','manual')")
          .run(parents[index], dependent);
        edges++;
      }
    }
    assert.ok(edges >= 500, `只造出 ${edges} 条边`);

    const deps = new CardDependencies(db);
    const original = db.query.bind(db);
    let calls = 0;
    db.query = sql => { calls++; return original(sql); };
    let blocked;
    try {
      blocked = deps.blocked();
    } finally {
      db.query = original;
    }
    assert.ok(calls <= 2, `blocked() 跑了 ${calls} 条 SQL，应该 ≤2`);

    // 参考实现：逐卡走 list()（单卡路径），再按同一条传递规则算阻塞集合
    const masteredOf = new Map();
    for (const dependent of dependents) for (const rule of deps.list(dependent)) masteredOf.set(rule.id, rule.mastered);
    const downstream = new Map();
    for (const row of db.query("SELECT prerequisite_id AS p,dependent_id AS d FROM card_dependency_overrides WHERE mode='require'").all()) {
      const list = downstream.get(String(row.p)) ?? [];
      list.push(String(row.d));
      downstream.set(String(row.p), list);
    }
    const expected = new Set();
    for (const [id, children] of downstream) if (masteredOf.get(id) !== true) for (const child of children) expected.add(child);
    for (const id of [...expected]) for (const child of downstream.get(id) ?? []) expected.add(child);

    assert.deepEqual([...blocked].sort(), [...expected].sort(), '批量与逐卡结果必须完全一致');
    assert.ok(blocked.size > 0, '这组夹具应当有被锁的卡');
  } finally {
    db.close();
  }
});

// 出卡队列的祖先链预取：深度 8 的候选卡，以前 pathFrom 逐层单查父节点，一次组队几百条 SQL。
test('深度 8 的候选卡组队：祖先链一次预取，SQL 次数不随候选数放大', async () => {
  const { StudyService } = require('../dist/storage-test.cjs');
  const db = new Repository(library());
  try {
    let parent = db.create({ kind: 'folder', title: '根' }).node;
    const chain = [parent.id];
    for (let depth = 1; depth <= 7; depth++) {
      parent = db.create({ kind: 'folder', parentId: parent.id, title: '第' + depth + '层' }).node;
      chain.push(parent.id);
    }
    const leaf = chain[chain.length - 1];
    const now = Date.now();
    for (let index = 0; index < 500; index++) {
      const id = db.create({ kind: 'material', parentId: leaf, title: '材料' + index, content: '正文' + index, answer: '' }).node.id;
      db.query('INSERT INTO reading_state(node_id,enabled,interval_ms,reps,due_at,reading_position) VALUES(?,1,?,1,?,0)')
        .run(id, DAY, now - DAY);
    }
    const service = await StudyService.create(db);

    const original = db.query.bind(db);
    let calls = 0;
    db.query = sql => { calls++; return original(sql); };
    let first, second;
    try {
      first = service.start(null, 'reading');
      calls = 0;
      second = service.start(null, 'reading');
    } finally {
      db.query = original;
    }
    assert.ok(first.item && first.item.id, '应当排出了待办卡片');
    assert.ok(calls <= 60, `组队跑了 ${calls} 条 SQL，说明祖先链还在逐张单查`);
    assert.equal(first.item.id, second.item.id, '两次组队排出的第一张必须一致');
  } finally {
    db.close();
  }
});
