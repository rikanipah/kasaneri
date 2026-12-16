const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const {
  Repository,
  StudyService,
  LoadBalancer,
  DEFAULT_SETTINGS,
  constrainedFuzzBounds,
  stableRandom,
  dayStartMs,
  offsetStudyDayStart,
  studyDayInterval,
  algorithmOverdueDays,
  isVisibleByActualDue,
  relativeOverdueRate,
  resolveReadingReadInterval,
  resolveThreeLayerInterval,
  reviewStateInterval,
  roundAlgorithmDays,
} = require('../dist/storage-test.cjs');

const DAY = 86400000;
const HOUR = 4;

function tempRepo(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const repo = new Repository(dir);
  return {
    repo,
    dir,
    close() {
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function spyLoadSql(repo, options = {}) {
  const log = { load: [], related: [], scanned: 0 };
  const original = repo.query.bind(repo);
  repo.query = sql => {
    const stmt = original(sql);
    if (/GROUP BY r\.review_deck_id,\s*r\.due_at/s.test(sql)) {
      return {
        iterate: (...args) => {
          log.load.push(/WITH windows/i.test(sql)
            ? JSON.parse(args[0]).flatMap(({ from, to }) => [from, to])
            : args);
          const iterator = stmt.iterate(...args);
          if (!options.countRows) return iterator;
          return {
            next() {
              const step = iterator.next();
              if (!step.done) log.scanned++;
              return step;
            },
            [Symbol.iterator]() {
              return this;
            },
          };
        },
      };
    }
    if (/JOIN card_relations/.test(sql)) {
      return {
        iterate: (...args) => {
          log.related.push(JSON.parse(args[0]));
          return stmt.iterate(...args);
        },
      };
    }
    if (/FROM card_relations/.test(sql)) {
      return {
        all: (...args) => {
          log.related.push(args);
          return stmt.all(...args);
        },
      };
    }
    return stmt;
  };
  return log;
}

function offsetArgs(now, args) {
  const start = dayStartMs(now, HOUR);
  return args.map(ms => Math.round((Number(ms) - start) / DAY));
}

function seedCards(repo, folderId, cards) {
  const iso = new Date(cards[0]?.now ?? Date.now()).toISOString();
  const insertNode = repo.db.prepare(
    `INSERT INTO nodes(id,parent_id,kind,title,content,answer,position,created_at,updated_at,folder_id,study_ready,push_ready)
     VALUES(?,?,'cloze',?,'q','a',?,?,?,?,1,1)`,
  );
  const insertCard = repo.db.prepare(
    `INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,updated_at,stage,enabled,review_deck_id,folder_id)
     VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6','{}',?,?,2,1,'review-deck:default',?)`,
  );
  repo.transaction(() => {
    repo.db.exec('PRAGMA defer_foreign_keys=ON');
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      insertNode.run(card.id, folderId, card.id, i, iso, iso, folderId);
      insertCard.run(card.id, card.dueAt, card.now ?? Date.now(), folderId);
    }
  });
}

function loadBalancer(repo, overrides = {}) {
  const settings = {
    ...DEFAULT_SETTINGS,
    dayStartHour: HOUR,
    loadBalance: true,
    reviewFuzz: false,
    easyDays: [1, 1, 1, 1, 1, 1, 1],
    ...overrides,
  };
  return { balancer: new LoadBalancer(repo, () => settings, () => 'P'), settings };
}

function makeLibrary(prefix, settingsOverrides = {}) {
  const ctx = tempRepo(prefix);
  const now = new Date(2026, 11, 15, 12, 0, 0).getTime();
  return (async () => {
    const service = await StudyService.create(ctx.repo, () => now);
    const config = service.config();
    await service.saveConfig({
      settings: {
        ...config.settings,
        enableShortTerm: false,
        dayStartHour: HOUR,
        reviewFuzz: false,
        loadBalance: false,
        maximumInterval: 365,
        rescheduleOnChange: false,
        learnAheadMinutes: 0,
        easyDays: [1, 1, 1, 1, 1, 1, 1],
        ...settingsOverrides,
      },
      shortcuts: config.shortcuts,
    });
    const folder = ctx.repo.create({ kind: 'folder', title: 'Deck' }).node;
    await service.hierarchyChanged();
    return { ...ctx, now, service, folder };
  })();
}

// ===== T00 三层间隔 =====

test('T00-1 三层间隔纯函数：总纲例算法10天/轻松日实际12天在第12天逾期2天、相对逾期率20%', () => {
  const base = new Date(2026, 11, 15, 12, 0, 0).getTime();
  const interval = resolveThreeLayerInterval({
    baseNow: base,
    dayStartHour: HOUR,
    algorithmIntervalDays: 10,
    actualDays: 12,
    minimumDays: 1,
    maximumDays: 365,
  });
  assert.equal(interval.algorithm.algorithmIntervalDays, 10);
  assert.equal(interval.algorithm.algorithmDays, 10);
  assert.equal(interval.algorithm.algorithmDueAt, offsetStudyDayStart(base, HOUR, 10));
  assert.equal(interval.actual.actualDays, 12);
  assert.equal(interval.actual.actualDueAt, offsetStudyDayStart(base, HOUR, 12));

  const atDay = days =>
    offsetStudyDayStart(base, HOUR, days) + 8 * 3600000;
  const { actualDueAt } = interval.actual;
  const { algorithmDueAt, algorithmDays } = interval.algorithm;
  assert.equal(isVisibleByActualDue(atDay(11), { actual: { actualDueAt } }), false);
  assert.equal(algorithmOverdueDays(atDay(11), { algorithm: { algorithmDueAt } }, HOUR), 1);
  assert.equal(relativeOverdueRate(atDay(12), { algorithm: { algorithmDueAt, algorithmDays } }, HOUR), 0.2);
  assert.equal(isVisibleByActualDue(atDay(9), interval), false);
  assert.equal(isVisibleByActualDue(atDay(11), interval), false, '实际到期日前一天仍不可见');
  assert.equal(algorithmOverdueDays(atDay(9), interval, HOUR), 0);
  assert.equal(algorithmOverdueDays(atDay(11), interval, HOUR), 1, '第11天未出卡但算法已逾期1天');
  assert.equal(isVisibleByActualDue(atDay(12), interval), true, '第12天达到实际到期日才可见');
  assert.equal(algorithmOverdueDays(atDay(12), interval, HOUR), 2);
  assert.equal(relativeOverdueRate(atDay(12), interval, HOUR), 0.2, '相对算法间隔逾期 2/10 = 20%');
  assert.equal(algorithmOverdueDays(atDay(13), interval, HOUR), 3);
  assert.equal(relativeOverdueRate(atDay(13), interval, HOUR), 0.3);

  // 同一冻结算法输入：关闭调整（实际=算法）时算法日期仍不变，仅实际日期与可见性改变
  const noAdjustment = resolveThreeLayerInterval({
    baseNow: base,
    dayStartHour: HOUR,
    algorithmIntervalDays: 10,
    actualDays: 10,
    minimumDays: 1,
    maximumDays: 365,
  });
  assert.equal(noAdjustment.algorithm.algorithmDueAt, interval.algorithm.algorithmDueAt, '调整因素不改变算法到期日');
  assert.notEqual(noAdjustment.actual.actualDueAt, interval.actual.actualDueAt, '调整因素改变实际到期日');
  assert.equal(isVisibleByActualDue(atDay(10), noAdjustment), true);
  assert.equal(isVisibleByActualDue(atDay(10), interval), false);
  // 第12天两者的算法逾期均为2天：多出的2天同样计入逾期
  assert.equal(algorithmOverdueDays(atDay(12), noAdjustment, HOUR), 2);
  assert.equal(relativeOverdueRate(atDay(12), noAdjustment, HOUR), 0.2);

  // 待办读完同样套用三层语义：1.5天算法间隔保留小数，实际到期四舍五入为2天
  const todo = resolveReadingReadInterval(base, HOUR, 1.5 * DAY);
  assert.equal(todo.algorithm.algorithmIntervalDays, 1.5);
  assert.equal(todo.algorithm.algorithmDays, 2);
  assert.equal(todo.actual.actualDays, 2);
  assert.equal(todo.actual.actualDueAt, offsetStudyDayStart(base, HOUR, 2));
  // 新卡首次等待 0 天允许
  const zeroWait = resolveReadingReadInterval(base, HOUR, 0);
  assert.equal(zeroWait.actual.actualDays, 0);
  assert.equal(zeroWait.actual.actualDueAt, base);
  // 连续多次排到同一天允许（1.3、1.69 天都取整为 1/2 天）
  assert.equal(resolveThreeLayerInterval({ baseNow: base, dayStartHour: HOUR, algorithmIntervalDays: 1.3, actualDays: 1 }).actual.actualDays, 1);
  assert.equal(resolveThreeLayerInterval({ baseNow: base, dayStartHour: HOUR, algorithmIntervalDays: 1.69, actualDays: 2 }).actual.actualDays, 2);
});

test('T00-2 三层间隔字段解析：兼容旧状态且显式算法字段优先', () => {
  const base = new Date(2026, 11, 15, 12, 0, 0).getTime();
  const actualDue = offsetStudyDayStart(base, HOUR, 12);
  assert.equal(reviewStateInterval({}, actualDue, HOUR, 365), null, '旧状态缺 finalIntervalDays 时交回旧口径');
  assert.equal(reviewStateInterval({ scheduledDays: 10 }, actualDue, HOUR, 365), null);
  const derived = reviewStateInterval(
    { scheduledDays: 10, finalIntervalDays: 12, lastReviewAt: new Date(base).toISOString() },
    actualDue,
    HOUR,
    365,
  );
  assert.ok(derived);
  assert.equal(derived.algorithm.algorithmIntervalDays, 10);
  assert.equal(derived.algorithm.algorithmDays, 10);
  assert.equal(derived.algorithm.algorithmDueAt, offsetStudyDayStart(base, HOUR, 10));
  assert.equal(derived.actual.actualDays, 12);
  assert.equal(derived.actual.actualDueAt, actualDue);
  const explicit = reviewStateInterval(
    {
      scheduledDays: 1,
      finalIntervalDays: 12,
      algorithmIntervalDays: 100,
      algorithmRoundedDays: 100,
      algorithmDueAt: new Date(offsetStudyDayStart(base, HOUR, 100)).toISOString(),
      lastReviewAt: new Date(base).toISOString(),
    },
    actualDue,
    HOUR,
    365,
  );
  assert.equal(explicit.algorithm.algorithmIntervalDays, 100);
  assert.equal(explicit.algorithm.algorithmDays, 100);
  assert.equal(explicit.algorithm.algorithmDueAt, offsetStudyDayStart(base, HOUR, 100));
  assert.equal(roundAlgorithmDays(110, 1, 80), 80);

  // 旧/迁移状态里的非正数字段按缺失处理：scheduledDays=0 不得被当作算法间隔 0 再夹到 1 天，
  // 应回退 finalIntervalDays，使到期时相对逾期率为 0（旧实现会得 11/1 = 1100% 虚高）
  const legacyZeroScheduled = reviewStateInterval(
    { scheduledDays: 0, finalIntervalDays: 12, lastReviewAt: base },
    actualDue,
    HOUR,
    365,
  );
  assert.ok(legacyZeroScheduled);
  assert.equal(legacyZeroScheduled.algorithm.algorithmIntervalDays, 12, 'scheduledDays=0 按缺失回退 finalIntervalDays');
  assert.equal(legacyZeroScheduled.algorithm.algorithmDays, 12);
  assert.equal(legacyZeroScheduled.algorithm.algorithmDueAt, offsetStudyDayStart(base, HOUR, 12));
  assert.equal(legacyZeroScheduled.actual.actualDays, 12);
  assert.equal(relativeOverdueRate(actualDue, legacyZeroScheduled, HOUR), 0, '到期时相对逾期率为 0');
  assert.equal(relativeOverdueRate(actualDue - DAY, legacyZeroScheduled, HOUR), 0, '未到算法到期日相对逾期率为 0');
  assert.equal(relativeOverdueRate(actualDue + DAY, legacyZeroScheduled, HOUR), 1 / 12, '到期次日逾期 1 天');
  // 非正数显式算法字段同样按缺失处理，继续回退到 scheduledDays / finalIntervalDays
  const explicitZero = reviewStateInterval(
    { scheduledDays: 5, finalIntervalDays: 12, algorithmIntervalDays: 0, lastReviewAt: base },
    actualDue,
    HOUR,
    365,
  );
  assert.equal(explicitZero.algorithm.algorithmIntervalDays, 5, 'algorithmIntervalDays=0 按缺失回退 scheduledDays');
  assert.equal(explicitZero.algorithm.algorithmDays, 5);
  const explicitNegative = reviewStateInterval(
    { finalIntervalDays: 12, algorithmIntervalDays: -3, algorithmRoundedDays: -1, lastReviewAt: base },
    actualDue,
    HOUR,
    365,
  );
  assert.equal(explicitNegative.algorithm.algorithmIntervalDays, 12, '负数显式字段按缺失回退 finalIntervalDays');
  assert.equal(explicitNegative.algorithm.algorithmDays, 12);
  assert.equal(relativeOverdueRate(actualDue, explicitNegative, HOUR), 0);
  // 仅含非正数字段的旧状态仍视为不可分离，交回旧口径
  assert.equal(reviewStateInterval({ scheduledDays: 0, algorithmIntervalDays: 0 }, actualDue, HOUR, 365), null);
  assert.equal(reviewStateInterval({ scheduledDays: -4, lastReviewAt: base }, actualDue, HOUR, 365), null);
});

test('T00-3 调整因素开关只改变实际日期：底层算法状态、算法间隔与算法到期日不变', async () => {
  const f = await makeLibrary('kn-t00-adjust-');
  try {
    const { repo, service, folder, now } = f;
    const deckId = repo.zones.createContainer('review', 'Adjust deck');
    await service.hierarchyChanged();
    const cards = [];
    for (let i = 0; i < 8; i++) {
      const node = repo.create({ kind: 'cloze', parentId: folder.id, title: '调整' + i }).node;
      repo.save({ id: node.id, revision: 0, content: 'Q' + i, answer: 'A' + i });
      service.register(node.id);
      service.setEnabled(node.id, true);
      cards.push(node);
    }
    repo.zones.moveCards('review', cards.map(c => c.id), deckId);
    await service.hierarchyChanged();
    const seedState = card => {
      const raw = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
      return {
        ...raw,
        state: 2,
        stability: 20,
        stabilityFast: 20,
        difficulty: 5,
        reps: 7,
        lapses: 0,
        scheduledDays: 20,
        finalIntervalDays: 20,
        lastReviewAt: new Date(now - 20 * DAY).toISOString(),
        dueAt: new Date(now).toISOString(),
      };
    };
    const seeds = new Map(cards.map(card => [card.id, JSON.stringify(seedState(card))]));
    const runScenario = async settings => {
      const config = service.config();
      await service.saveConfig({
        settings: { ...config.settings, ...settings, rescheduleOnChange: false },
        shortcuts: config.shortcuts,
      });
      for (const card of cards) {
        repo.query('UPDATE review_cards SET state=?,stage=2,day_learning=0,learning_step=0,due_at=?,revision=revision+1 WHERE node_id=?').run(
          seeds.get(card.id),
          now,
          card.id,
        );
      }
      service.invalidate();
      service.startDeck(deckId, 'cards');
      for (let i = 0; i < cards.length; i++) {
        const snap = service.refresh();
        assert.ok(snap && snap.item, '第' + i + '张应可出卡');
        service.grade({
          sessionId: snap.sessionId,
          token: snap.item.token,
          revision: snap.item.revision,
          rating: 3,
        });
      }
      return cards.map(card => {
        const row = repo.query('SELECT state,due_at FROM review_cards WHERE node_id=?').get(card.id);
        return { id: card.id, dueAt: Number(row.due_at), state: JSON.parse(row.state) };
      });
    };
    const base = await runScenario({ loadBalance: false, reviewFuzz: false });
    const fuzzOnly = await runScenario({ loadBalance: false, reviewFuzz: true });
    const balanceOnly = await runScenario({ loadBalance: true, reviewFuzz: false });
    const both = await runScenario({ loadBalance: true, reviewFuzz: true });
    const scenarioRuns = [fuzzOnly, balanceOnly, both];
    for (const runResult of scenarioRuns) {
      for (let i = 0; i < base.length; i++) {
        const b = base[i];
        const s = runResult[i];
        assert.equal(s.state.scheduledDays, b.state.scheduledDays, '算法间隔（FSRS 原始 scheduledDays）不变');
        for (const key of ['stability', 'stabilityFast', 'difficulty', 'reps', 'lapses', 'state', 'lastReviewAt']) {
          assert.deepEqual(s.state[key], b.state[key], key + ' 属于底层算法状态，不得被调整因素改写');
        }
        assert.equal(s.state.finalIntervalDays, studyDayInterval(now, s.dueAt, HOUR));
        assert.equal(new Date(s.state.dueAt).getTime(), s.dueAt);
        const algorithmDue = offsetStudyDayStart(
          new Date(s.state.lastReviewAt).getTime(),
          HOUR,
          Math.max(1, Math.round(s.state.scheduledDays)),
        );
        const baselineAlgorithmDue = offsetStudyDayStart(
          new Date(b.state.lastReviewAt).getTime(),
          HOUR,
          Math.max(1, Math.round(b.state.scheduledDays)),
        );
        assert.equal(algorithmDue, baselineAlgorithmDue, '算法到期日不变');
      }
    }
    assert.ok(
      fuzzOnly.some((row, i) => row.dueAt !== base[i].dueAt),
      'fuzz 开启后至少有一张卡实际到期日改变',
    );
    assert.ok(
      balanceOnly.some((row, i) => row.dueAt !== base[i].dueAt),
      '负载均衡开启后至少有一张卡实际到期日改变',
    );
  } finally {
    f.close();
  }
});

test('T00-4 复习队列相对逾期率看算法到期日、入队门槛看实际到期日', async () => {
  // 使用可调时钟重跑顺序断言
  const f2 = await (async () => {
    const ctx = tempRepo('kn-t00-relative-clock-');
    let now = new Date(2026, 11, 15, 12, 0, 0).getTime();
    const service = await StudyService.create(ctx.repo, () => now);
    const config = service.config();
    await service.saveConfig({
      settings: {
        ...config.settings,
        enableShortTerm: false,
        dayStartHour: HOUR,
        loadBalance: false,
        reviewFuzz: false,
        reviewOrder: 'relative',
        maximumInterval: 365,
        learnAheadMinutes: 0,
        rescheduleOnChange: false,
      },
      shortcuts: config.shortcuts,
    });
    const folder = ctx.repo.create({ kind: 'folder', title: 'Deck' }).node;
    await service.hierarchyChanged();
    const deckId = ctx.repo.zones.createContainer('review', 'Relative deck');
    await service.hierarchyChanged();
    return { ...ctx, service, folder, deckId, setNow: value => (now = value), getNow: () => now };
  })();
  try {
    const { repo, service, folder, deckId } = f2;
    const base = new Date(2026, 11, 15, 12, 0, 0).getTime();
    const make = async title => {
      const node = repo.create({ kind: 'cloze', parentId: folder.id, title }).node;
      repo.save({ id: node.id, revision: 0, content: 'Q', answer: 'A' });
      service.register(node.id);
      service.setEnabled(node.id, true);
      repo.zones.moveCards('review', [node.id], deckId);
      return node;
    };
    const seed = (node, algoDays, actualDays, actualOffset) => {
      const raw = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(node.id).state);
      const due = offsetStudyDayStart(base, HOUR, actualOffset);
      const state = {
        ...raw,
        state: 2,
        stability: 10,
        stabilityFast: 10,
        difficulty: 5,
        reps: 3,
        scheduledDays: algoDays,
        finalIntervalDays: actualDays,
        lastReviewAt: new Date(base).toISOString(),
        dueAt: new Date(due).toISOString(),
      };
      repo.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state), due, node.id);
    };
    const x = await make('X');
    const y = await make('Y');
    const z = await make('Z');
    const hidden = await make('W');
    seed(x, 10, 12, 12);
    seed(y, 4, 4, 4);
    seed(z, 11, 11, 11);
    seed(hidden, 5, 13, 13);
    f2.setNow(offsetStudyDayStart(base, HOUR, 12) + 8 * 3600000);
    service.invalidate();
    const order = [];
    service.startDeck(deckId, 'cards');
    for (let i = 0; i < 3; i++) {
      const snap = service.refresh();
      assert.ok(snap && snap.item, '应还有第' + (i + 1) + '张');
      order.push(snap.item.id);
      service.grade({
        sessionId: snap.sessionId,
        token: snap.item.token,
        revision: snap.item.revision,
        rating: 3,
      });
    }
    assert.deepEqual(order, [y.id, x.id, z.id], '相对逾期率：Y(200%) > X(2/10=20%) > Z(1/11≈9.1%)');
    assert.equal(service.counts()[deckId].review, 0, 'W 实际到期日未到，不计入到期');
    // 纯解析核对 X 的 20%
    const xState = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(x.id).state);
    const layer = reviewStateInterval(
      { scheduledDays: 10, finalIntervalDays: 12, lastReviewAt: new Date(base).toISOString() },
      offsetStudyDayStart(base, HOUR, 12),
      HOUR,
      365,
    );
    assert.equal(relativeOverdueRate(offsetStudyDayStart(base, HOUR, 12) + 8 * 3600000, layer, HOUR), 0.2);
    assert.ok(xState);
  } finally {
    f2.close();
  }
  const f3 = await makeLibrary('kn-t00-hidden-', { reviewOrder: 'relative' });
  try {
    const { repo, service, folder, now } = f3;
    const deckId = repo.zones.createContainer('review', 'Hidden deck');
    await service.hierarchyChanged();
    const node = repo.create({ kind: 'cloze', parentId: folder.id, title: '实际未到期' }).node;
    repo.save({ id: node.id, revision: 0, content: 'Q', answer: 'A' });
    service.register(node.id);
    service.setEnabled(node.id, true);
    repo.zones.moveCards('review', [node.id], deckId);
    const raw = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(node.id).state);
    const due = offsetStudyDayStart(now, HOUR, 3);
    const state = {
      ...raw,
      state: 2,
      stability: 10,
      difficulty: 5,
      reps: 3,
      scheduledDays: 1,
      finalIntervalDays: 3,
      lastReviewAt: new Date(now).toISOString(),
      dueAt: new Date(due).toISOString(),
    };
    repo.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(JSON.stringify(state), due, node.id);
    service.invalidate();
    assert.equal(service.counts()[deckId].review, 0, '算法到期日已过但实际到期日未到，不出卡');
    assert.equal(service.startDeck(deckId, 'cards').item, null);
  } finally {
    f3.close();
  }
});

// 注意：Schema 47 没有待办轻松日/fuzz 字段与「待办与复习保持一致」共享开关（停点，见回传 §9）。
// 本用例待办侧断言只是「开关/配置变化不改变今天已到期待办顺序与到期日」的不变性护栏（不是待办轻松日功能验证）；
// 「共用/独立」只在 LoadBalancer 纯函数层用两个分别传入不同 easyDays 的实例验证。
test('T00-5 轻松日不改今天已到期复习/待办顺序（待办侧仅不变性护栏）；共用/独立配置仅在 LoadBalancer 纯函数层影响实际选日', async () => {
  const easyProfile = [1, 1, 1, 1, 1, 1, 0.0001];
  const f = await makeLibrary('kn-t00-easy-');
  try {
    const { repo, service, folder, now } = f;
    const clockNow = now;
    const make = async (kind, title) => {
      const node = repo.create({ kind, parentId: folder.id, title }).node;
      repo.save({ id: node.id, revision: 0, content: 'Q' + title, answer: kind === 'cloze' ? 'A' : '' });
      service.register(node.id);
      service.setEnabled(node.id, true);
      return node;
    };
    const review = [await make('cloze', 'R1'), await make('cloze', 'R2'), await make('cloze', 'R3')];
    const reading = [await make('material', 'T1'), await make('material', 'T2')];
    const reviewSeeds = new Map();
    let stateOrder = 0;
    for (const card of review) {
      const raw = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
      const state = {
        ...raw,
        state: 2,
        stability: 10,
        difficulty: 5,
        reps: 2,
        scheduledDays: 5,
        finalIntervalDays: 5,
        lastReviewAt: new Date(clockNow - 5 * DAY).toISOString(),
        dueAt: new Date(clockNow).toISOString(),
      };
      reviewSeeds.set(card.id, JSON.stringify(state));
      repo.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?').run(
        JSON.stringify(state),
        clockNow + stateOrder++ * 1000,
        card.id,
      );
    }
    service.invalidate();
    const config = service.config();
    const orderFor = async settings => {
      await service.saveConfig({ settings: { ...config.settings, ...settings }, shortcuts: config.shortcuts });
      for (const card of review) {
        repo.query('UPDATE review_cards SET state=?,stage=2,day_learning=0,due_at=?,revision=revision+1 WHERE node_id=?').run(
          reviewSeeds.get(card.id),
          clockNow,
          card.id,
        );
      }
      for (const card of reading) {
        repo.query(
          'UPDATE reading_state SET due_at=?,enabled=1,reps=0,interval_ms=0,last_read_at=NULL,revision=revision+1 WHERE node_id=?',
        ).run(clockNow, card.id);
      }
      service.invalidate();
      const dueReview = repo
        .query('SELECT node_id,due_at FROM review_cards WHERE node_id IN (?,?,?)')
        .all(review[0].id, review[1].id, review[2].id)
        .map(row => [row.node_id, row.due_at]);
      const dueReading = repo
        .query('SELECT node_id,due_at FROM reading_state WHERE node_id IN (?,?)')
        .all(reading[0].id, reading[1].id)
        .map(row => [row.node_id, row.due_at]);
      const reviewOrder = [];
      service.startDeck(folder.id, 'cards');
      for (let i = 0; i < review.length; i++) {
        const snap = service.refresh();
        if (!snap || !snap.item) break;
        reviewOrder.push(snap.item.id);
        service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3 });
      }
      const readingOrder = [];
      service.startDeck(folder.id, 'reading');
      for (let i = 0; i < reading.length; i++) {
        const snap = service.refresh('reading');
        if (!snap || !snap.item) break;
        readingOrder.push(snap.item.id);
        service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'read' });
      }
      service.stop();
      return { reviewOrder, readingOrder, dueReview, dueReading };
    };
    const before = await orderFor({ easyDays: [1, 1, 1, 1, 1, 1, 1], loadBalance: false, reviewFuzz: false });
    const after = await orderFor({ easyDays: easyProfile, loadBalance: false, reviewFuzz: false });
    // 待办侧为不变性护栏：Schema 47 待办不读 easyDays（唯一消费点是 load-balancer.ts 的权重），
    // 这里只证明改 easyDays 不影响今天已到期的待办/复习顺序、不改写其到期日；不代表待办轻松日/fuzz 已实现。
    assert.deepEqual(after.reviewOrder, before.reviewOrder, '轻松日不改变今天已到期复习卡的推送顺序');
    assert.deepEqual(after.readingOrder, before.readingOrder, '待办侧不变性护栏：轻松日配置不改变今天已到期待办顺序');
    assert.deepEqual(after.dueReview, before.dueReview, '轻松日不改写今天已到期卡片的实际到期日');
    assert.deepEqual(after.dueReading, before.dueReading, '待办侧不变性护栏：轻松日配置不改写待办到期日');

    // 纯 LoadBalancer 固定种子：验证「不同 easyDays 配置（共用/独立选日）只改变实际落定日、不越出安全区间，并避开重度轻松日」。
    // 共用/独立仅在此纯函数层验证：两个实例各自传入 allOne 与 easyProfile 两套配置，无共享开关实现。
    const { repo: bare, close } = tempRepo('kn-t00-easy-pure-');
    try {
      const base = new Date(2026, 11, 15, 12, 0, 0).getTime();
      const allOne = loadBalancer(bare, { easyDays: [1, 1, 1, 1, 1, 1, 1] }).balancer;
      const easy = loadBalancer(bare, { easyDays: easyProfile }).balancer;
      const request = {
        algorithmIntervalDays: 30,
        minimumDays: 1,
        maximumDays: 365,
        baseNow: base,
        currentNow: base,
        reps: 7,
      };
      const shared = allOne.resolveReviewInterval('abc', 'review-deck:default', request);
      const independent = easy.resolveReviewInterval('abc', 'review-deck:default', request);
      // 同一算法输入：算法到期日与算法整数间隔完全相同
      assert.equal(independent.algorithmIntervalDays, shared.algorithmIntervalDays);
      assert.equal(independent.algorithmRoundedDays, shared.algorithmRoundedDays);
      assert.equal(independent.algorithmDueAt, shared.algorithmDueAt);
      const [lower, upper] = constrainedFuzzBounds(30, 1, 365);
      for (const result of [shared, independent]) {
        assert.ok(result.actualIntervalDays >= lower && result.actualIntervalDays <= upper);
      }
      assert.notEqual(independent.actualIntervalDays, shared.actualIntervalDays, '独立轻松日配置只改变实际选日');
      const chosen = offsetStudyDayStart(base, HOUR, independent.actualIntervalDays);
      const weekday = (new Date(chosen).getDay() + 6) % 7;
      assert.ok(easyProfile[weekday] > 0.5, '实际落定日避开重度轻松日');
    } finally {
      close();
    }
  } finally {
    f.close();
  }
});

test('T00-6 待办读完保留未取整内部算法间隔、实际到期四舍五入到整数学习日且可见性随实际日', async () => {
  const ctx = tempRepo('kn-t00-reading-clock-');
  try {
    let now = new Date(2026, 11, 15, 12, 0, 0).getTime();
    const service = await StudyService.create(ctx.repo, () => now);
    const config = service.config();
    await service.saveConfig({
      settings: {
        ...config.settings,
        dayStartHour: HOUR,
        readingInitialDays: 1,
        readingLaterDays: 1,
        learnAheadMinutes: 0,
        rescheduleOnChange: false,
      },
      shortcuts: config.shortcuts,
    });
    const folder = ctx.repo.create({ kind: 'folder', title: 'Reading' }).node;
    await service.hierarchyChanged();
    const node = ctx.repo.create({ kind: 'material', parentId: folder.id, title: '待办' }).node;
    ctx.repo.save({ id: node.id, revision: 0, content: '内容', answer: '' });
    service.register(node.id);
    service.setEnabled(node.id, true);
    service.setPriority(folder.id, 9);
    service.invalidate();
    let snap = service.startDeck(folder.id, 'reading');
    assert.equal(snap.item.id, node.id);
    assert.equal(snap.item.pushPreview.readDays, 1);
    service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'read' });
    let row = ctx.repo.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id);
    assert.equal(row.interval_ms, 1 * DAY, '首次读完算法间隔 1 天');
    assert.equal(row.due_at, offsetStudyDayStart(now, HOUR, 1), '实际到期日对齐到下一个学习日');
    // 未到实际到期日不可见
    now = row.due_at - 60000;
    service.invalidate();
    assert.equal(service.counts()[folder.id].readingDue, 0);
    assert.equal(service.startDeck(folder.id, 'reading').item, null);
    // 到实际到期日才可见
    now = row.due_at;
    service.invalidate();
    assert.equal(service.counts()[folder.id].readingDue, 1);
    snap = service.startDeck(folder.id, 'reading');
    assert.equal(snap.item.id, node.id);
    assert.equal(snap.item.pushPreview.readDays, 2, '1.5 天算法间隔四舍五入为 2 个学习日');
    service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'read' });
    row = ctx.repo.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id);
    assert.equal(row.interval_ms, 1.5 * DAY, '保留未取整的 1.5 天内部算法间隔供后续增长');
    assert.equal(row.due_at, offsetStudyDayStart(now, HOUR, 2), '实际到期日四舍五入为 2 天');
    // 连续多次排到同一天允许：2.25 天四舍五入仍为 2 天
    now = row.due_at;
    service.invalidate();
    snap = service.startDeck(folder.id, 'reading');
    assert.equal(snap.item.id, node.id);
    service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'read' });
    row = ctx.repo.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id);
    assert.equal(row.interval_ms, 2.25 * DAY, '继续保留未取整的 2.25 天内部间隔');
    assert.equal(row.due_at, offsetStudyDayStart(now, HOUR, 2) + 0);
    assert.equal(studyDayInterval(now, row.due_at, HOUR), 2, '连续两次排到相同天数允许');
  } finally {
    ctx.close();
  }
  // 新卡首次等待 0 天
  const ctx2 = tempRepo('kn-t00-reading-zero-');
  try {
    const now = new Date(2026, 11, 15, 12, 0, 0).getTime();
    const service = await StudyService.create(ctx2.repo, () => now);
    const config = service.config();
    await service.saveConfig({
      settings: { ...config.settings, dayStartHour: HOUR, readingInitialDays: 0, learnAheadMinutes: 0, rescheduleOnChange: false },
      shortcuts: config.shortcuts,
    });
    const folder = ctx2.repo.create({ kind: 'folder', title: 'Zero' }).node;
    await service.hierarchyChanged();
    const node = ctx2.repo.create({ kind: 'material', parentId: folder.id, title: '零等待' }).node;
    ctx2.repo.save({ id: node.id, revision: 0, content: '内容', answer: '' });
    service.register(node.id);
    service.setEnabled(node.id, true);
    service.invalidate();
    const snap = service.startDeck(folder.id, 'reading');
    assert.equal(snap.item.id, node.id);
    assert.equal(snap.item.pushPreview.readDays, undefined, '不足 1 天的首次等待按当天显示');
    assert.equal(snap.item.pushPreview.read, now, '新卡首次等待 0 天，当天即可出卡');
    service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'read' });
    const row = ctx2.repo.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id);
    assert.equal(row.due_at, now, '新卡首次等待可为 0 天');
    assert.equal(row.interval_ms, 0);
  } finally {
    ctx2.close();
  }
});

// ===== F05 负载均衡 =====

test('F05-1 长间隔 89/90/91/99/100/101/110/180/365 的候选闭区间与按需负载查询窗口', () => {
  const ctx = tempRepo('kn-f05-lengths-');
  try {
    const now = new Date(2026, 11, 14, 12, 0, 0).getTime();
    const hour = HOUR;
    const folder = ctx.repo.create({ kind: 'folder', title: 'Load' }).node;
    const cards = [];
    let n = 0;
    for (let off = 70; off <= 120; off++) {
      if ([88, 96, 107].includes(off)) continue;
      for (let j = 0; j < 4; j++) {
        cards.push({ id: 'L' + n++, dueAt: offsetStudyDayStart(now, hour, off), now });
      }
    }
    seedCards(ctx.repo, folder.id, cards);
    const log = spyLoadSql(ctx.repo);
    // 期望值写成显式常量表（不再复刻生产条件式）：[原始间隔, 最大间隔, 期望返回日, 期望负载 SQL 学习日偏移左端, 右端(开)]
    // 说明：现行安全窗口下 `ideal<=90 && upper<100` 的短缓存子条件只在 89/90 两行成立（期望窗 [0,100)），
    // 其余行（含 upper>=100 的行）都走按需长窗 [lower, upper+1]；因此现有长度集合下短缓存子条件的
    // `upper<100` 分支不可单独触发（它是防御条件），长窗子条件由 91 天及以上各行覆盖。
    const expected = [
      [89, 365, 88, 0, 100],
      [90, 365, 88, 0, 100],
      [91, 365, 96, 84, 99],
      [99, 365, 96, 92, 107],
      [100, 365, 96, 93, 108],
      [101, 365, 96, 94, 109],
      [110, 365, 107, 103, 118],
      [180, 365, 173, 169, 192],
      [365, 365, 346, 345, 366],
      [110, 80, 74, 0, 100],
      [110, 105, 104, 98, 106],
      [110, 110, 107, 103, 111],
    ];
    for (const [raw, max, actual, windowLo, windowHi] of expected) {
      log.load.length = 0;
      log.related.length = 0;
      const { balancer } = loadBalancer(ctx.repo);
      const result = balancer.resolveReviewInterval('F05', 'review-deck:default', {
        algorithmIntervalDays: raw,
        minimumDays: 1,
        maximumDays: max,
        baseNow: now,
        currentNow: now,
        reps: 7,
      });
      const [lower, upper] = constrainedFuzzBounds(raw, 1, max);
      const ideal = Math.min(max, Math.max(1, Math.round(raw)));
      assert.equal(result.algorithmRoundedDays, ideal, `raw=${raw} max=${max} 算法取整`);
      assert.equal(result.actualIntervalDays, actual, `raw=${raw} max=${max} 返回日期`);
      assert.equal(result.source, 'load-balance');
      assert.equal(log.load.length, 1, `raw=${raw} 每次冷查 1 次负载 SQL`);
      assert.equal(log.related.length, 1, `raw=${raw} 关联查询 1 次`);
      // 显式常量表核对 SQL 实参（学习日偏移）；另核对常量表自身与安全窗口的对应关系
      const expectedWindow = [windowLo, windowHi];
      assert.deepEqual(
        offsetArgs(now, log.load[0]),
        expectedWindow,
        `raw=${raw} max=${max} 应按学习日读取候选闭区间，SQL 右端为上界次日`,
      );
      if (windowLo > 0) {
        assert.equal(windowLo, Math.max(0, lower), '长窗左端=候选下界');
        assert.equal(windowHi, upper + 1, '长窗右端=上界次日');
        assert.ok(offsetArgs(now, log.load[0])[0] > 0, '长窗不从第 1 天预载');
      } else {
        assert.ok(ideal <= 90 && upper < 100, '只有短缓存子条件成立时才期望 [0,100)');
      }
    }
  } finally {
    ctx.close();
  }
});

test('F05-2 100天缓存边界与增量更新：短缓存复用零SQL、长窗不污染缓存、缺桶不得当0负载', () => {
  const ctx = tempRepo('kn-f05-cache-');
  try {
    const now = new Date(2026, 11, 14, 12, 0, 0).getTime();
    const hour = HOUR;
    const folder = ctx.repo.create({ kind: 'folder', title: 'Cache' }).node;
    const cards = [];
    let n = 0;
    for (const off of [99, 100, 101, 110]) {
      for (let j = 0; j < 4; j++) cards.push({ id: 'C' + n++, dueAt: offsetStudyDayStart(now, hour, off), now });
    }
    seedCards(ctx.repo, folder.id, cards);
    const log = spyLoadSql(ctx.repo);
    const { balancer } = loadBalancer(ctx.repo);
    const first = balancer.counts(now);
    assert.equal(log.load.length, 1);
    assert.deepEqual(offsetArgs(now, log.load[0]), [0, 100], '短缓存只加载 [0,100)');
    assert.equal(first.counts.get('P').get(99), 4);
    assert.equal(first.counts.get('P').get(100), undefined, '短缓存不含第100天桶');
    assert.equal(balancer.counts(now), first, '同 stamp 复用同一缓存对象');
    assert.equal(log.load.length, 1, '缓存复用零 SQL');

    // 增量更新：短缓存范围内正确增减，缓存外日期不伪造桶
    balancer.adjust('P', 2, 1, offsetStudyDayStart(now, hour, 99), 1);
    assert.equal(first.counts.get('P').get(99), 5);
    balancer.adjust('P', 2, 1, offsetStudyDayStart(now, hour, 100), 1);
    balancer.adjust('P', 2, 1, offsetStudyDayStart(now, hour, 110), 1);
    assert.equal(first.counts.get('P').get(100), undefined, '短缓存外的增量不落入缺桶');
    assert.equal(first.counts.get('P').get(110), undefined);
    balancer.adjust('P', 2, 1, offsetStudyDayStart(now, hour, 99), -1);
    assert.equal(first.counts.get('P').get(99), 4);

    // 穿插 100 / 110 天长窗查询 → 各自按需窄查，短缓存对象和失效逻辑不变
    const beforeLong = log.load.length;
    const r100 = balancer.resolveReviewInterval('F05', 'review-deck:default', {
      algorithmIntervalDays: 100,
      minimumDays: 1,
      maximumDays: 365,
      baseNow: now,
      currentNow: now,
      reps: 7,
    });
    assert.equal(log.load.length, beforeLong + 1);
    assert.deepEqual(offsetArgs(now, log.load[log.load.length - 1]), [93, 108]);
    assert.equal(balancer.counts(now), first, '长窗查询不得替换短缓存对象');
    const r110 = balancer.resolveReviewInterval('F05', 'review-deck:default', {
      algorithmIntervalDays: 110,
      minimumDays: 1,
      maximumDays: 365,
      baseNow: now,
      currentNow: now,
      reps: 7,
    });
    assert.deepEqual(offsetArgs(now, log.load[log.load.length - 1]), [103, 118]);
    assert.equal(balancer.counts(now), first);
    assert.ok(r100.actualIntervalDays >= 93 && r100.actualIntervalDays <= 107);
    assert.ok(r110.actualIntervalDays >= 103 && r110.actualIntervalDays <= 117);

    // 89 天短间隔复用缓存：零新增负载 SQL、缓存对象不变
    const beforeShort = log.load.length;
    const r89 = balancer.resolveReviewInterval('F05', 'review-deck:default', {
      algorithmIntervalDays: 89,
      minimumDays: 1,
      maximumDays: 365,
      baseNow: now,
      currentNow: now,
      reps: 7,
    });
    assert.equal(log.load.length, beforeShort, '89 天短缓存热路径零 SQL');
    assert.equal(balancer.counts(now), first);
    const [shortLo, shortHi] = constrainedFuzzBounds(89, 1, 365);
    assert.ok(r89.actualIntervalDays >= shortLo && r89.actualIntervalDays <= shortHi);
    assert.equal(r89.source, 'load-balance');

    // 合成表变化后重读（写入触发 stamp 变化）
    ctx.repo.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(
      offsetStudyDayStart(now, hour, 95),
      cards[0].id,
    );
    const refreshed = balancer.counts(now);
    assert.notEqual(refreshed, first, '合成表变化后短缓存失效重读');
    assert.equal(log.load.length, beforeShort + 1);
    assert.equal(refreshed.counts.get('P').get(95), 1);
    assert.equal(refreshed.counts.get('P').get(99), 3);
  } finally {
    ctx.close();
  }
  // 缺桶不得当 0 负载：候选日 93..107 各有 8 张卡；旧实现把缓存在 100 天外的缺桶当空载会选 101，修复后真实负载加权返回 96
  const ctx2 = tempRepo('kn-f05-missing-bucket-');
  try {
    const now = new Date(2026, 11, 14, 12, 0, 0).getTime();
    const hour = HOUR;
    const folder = ctx2.repo.create({ kind: 'folder', title: 'Missing' }).node;
    const cards = [];
    let n = 0;
    for (let off = 93; off <= 107; off++) {
      for (let j = 0; j < 8; j++) cards.push({ id: 'M' + n++, dueAt: offsetStudyDayStart(now, hour, off), now });
    }
    seedCards(ctx2.repo, folder.id, cards);
    const log = spyLoadSql(ctx2.repo);
    const { balancer } = loadBalancer(ctx2.repo);
    const cache = balancer.counts(now);
    assert.deepEqual(offsetArgs(now, log.load[0]), [0, 100]);
    assert.equal(cache.counts.get('P').get(100), undefined, '短缓存缺 100 天桶');
    const result = balancer.resolveReviewInterval('F05', 'review-deck:default', {
      algorithmIntervalDays: 100,
      minimumDays: 1,
      maximumDays: 365,
      baseNow: now,
      currentNow: now,
      reps: 7,
    });
    assert.deepEqual(offsetArgs(now, log.load[log.load.length - 1]), [93, 108], '按需查询覆盖候选闭区间全部日期');
    assert.equal(balancer.counts(now), cache, '长窗结果用完即弃，不改短缓存');
    assert.equal(result.actualIntervalDays, 96, '100..107 天的真实负载参与加权，不再被当作 0 负载');
    // 若缺桶被当 0，同一权重与种子会选中 101（旧缺陷样本）
    assert.notEqual(result.actualIntervalDays, 101);
  } finally {
    ctx2.close();
  }
});

test('F05-3 关闭均衡零SQL原值返回、最大间隔截顶、无可调空间零SQL', () => {
  const ctx = tempRepo('kn-f05-boundaries-');
  try {
    const now = new Date(2026, 11, 14, 12, 0, 0).getTime();
    const log = spyLoadSql(ctx.repo);
    const request = (raw, minimumDays, maximumDays) => ({
      algorithmIntervalDays: raw,
      minimumDays,
      maximumDays,
      baseNow: now,
      currentNow: now,
      reps: 7,
    });
    // 最大间隔截顶：110 天 / 上限 80 → 74
    log.load.length = 0;
    log.related.length = 0;
    const capped = loadBalancer(ctx.repo, { loadBalance: true, reviewFuzz: false }).balancer;
    const cappedResult = capped.resolveReviewInterval('F05', 'review-deck:default', request(110, 1, 80));
    assert.equal(cappedResult.algorithmRoundedDays, 80);
    assert.equal(cappedResult.actualIntervalDays, 74, '最大间隔截顶后按安全窗口均衡');
    assert.equal(log.load.length, 1);
    // 关闭均衡：零 SQL 且原值返回
    log.load.length = 0;
    log.related.length = 0;
    const off = loadBalancer(ctx.repo, { loadBalance: false, reviewFuzz: false }).balancer;
    const offResult = off.resolveReviewInterval('F05', 'review-deck:default', request(110, 1, 80));
    assert.equal(offResult.actualIntervalDays, 80, '关闭均衡返回未调整的算法取整值');
    assert.equal(offResult.source, 'ideal');
    assert.equal(log.load.length, 0, '关闭均衡零负载 SQL');
    assert.equal(log.related.length, 0, '关闭均衡零关联 SQL');
    // 关闭均衡 + 开启 fuzz：仍零 SQL，原值（fuzz 随机）返回
    log.load.length = 0;
    log.related.length = 0;
    const offFuzz = loadBalancer(ctx.repo, { loadBalance: false, reviewFuzz: true }).balancer;
    const offFuzzResult = offFuzz.resolveReviewInterval('abc', 'review-deck:default', request(30, 1, 365));
    const [lo, hi] = constrainedFuzzBounds(30, 1, 365);
    const expectedFuzz = lo + Math.floor(stableRandom('abc|7') * (1 + hi - lo));
    assert.equal(offFuzzResult.actualIntervalDays, expectedFuzz, '关闭均衡保留原 fuzz 行为');
    assert.equal(log.load.length, 0);
    assert.equal(log.related.length, 0);
    // 上下界重合（最小=最大=105）零 SQL 返回原日
    for (const reviewFuzz of [false, true]) {
      log.load.length = 0;
      log.related.length = 0;
      const balancer = loadBalancer(ctx.repo, { loadBalance: true, reviewFuzz }).balancer;
      const noSpace = balancer.resolveReviewInterval('F05', 'review-deck:default', request(110, 105, 105));
      assert.equal(noSpace.algorithmRoundedDays, 105);
      assert.equal(noSpace.actualIntervalDays, 105, '无可调空间返回原日');
      assert.equal(log.load.length, 0, '无可调空间零负载 SQL');
      assert.equal(log.related.length, 0, '无可调空间零关联 SQL');
    }
    // 上下界重合但最大间隔小于算法间隔时同样截顶
    const clampOnly = loadBalancer(ctx.repo, { loadBalance: true, reviewFuzz: false }).balancer;
    const clamped = clampOnly.resolveReviewInterval('F05', 'review-deck:default', request(110, 1, 1));
    assert.equal(clamped.actualIntervalDays, 1);
  } finally {
    ctx.close();
  }
});

test('F05-4 正常评价与批量重排均走同一 LoadBalancer 规则，长间隔同样参与且预览=实写', async () => {
  // 正常评价：关闭均衡零 SQL、返回原理想日；开启均衡对 >90 天卡片执行负载查询并落定到安全窗口
  const offFixture = await makeLibrary('kn-f05-grade-off-', { loadBalance: false, reviewFuzz: false });
  try {
    const { repo, service, folder, now } = offFixture;
    const deckId = repo.zones.createContainer('review', 'Grade deck');
    await service.hierarchyChanged();
    const card = repo.create({ kind: 'cloze', parentId: folder.id, title: '长间隔' }).node;
    repo.save({ id: card.id, revision: 0, content: 'Q', answer: 'A' });
    service.register(card.id);
    service.setEnabled(card.id, true);
    repo.zones.moveCards('review', [card.id], deckId);
    await service.hierarchyChanged();
    const raw0 = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
    const seed = {
      ...raw0,
      state: 2,
      stability: 500,
      stabilityFast: 500,
      difficulty: 5,
      reps: 7,
      lapses: 0,
      lastReviewAt: new Date(now - 500 * DAY).toISOString(),
      dueAt: new Date(now).toISOString(),
    };
    repo.query('UPDATE review_cards SET state=?,stage=2,day_learning=0,due_at=? WHERE node_id=?').run(
      JSON.stringify(seed),
      now,
      card.id,
    );
    service.invalidate();
    const log = spyLoadSql(repo);
    const snap = service.startDeck(deckId, 'cards');
    assert.equal(snap.item.id, card.id);
    const preview = snap.item.preview.find(entry => entry.rating === 3);
    service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3 });
    const row = repo.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(card.id);
    const state = JSON.parse(row.state);
    assert.ok(state.scheduledDays > 90, '该样本算法间隔 >90 天：' + state.scheduledDays);
    assert.equal(state.finalIntervalDays, Math.min(365, Math.max(1, Math.round(state.scheduledDays))), '关闭均衡返回原理想值');
    assert.equal(Number(row.due_at), preview.dueAt, '预览与实写一致');
    assert.equal(log.load.length, 0, '关闭均衡正常评价零负载 SQL（含预览）');
    assert.equal(log.related.length, 0, '关闭均衡正常评价零关联 SQL（含预览）');
  } finally {
    offFixture.close();
  }

  // 注意：maximumInterval 设为 1000 而非 365。若上限恰为 365，FSRS 原始间隔截到 365 后，
  // 四档预览的强制最小日会逐档递推（Hard 落点受随机节点 ID 影响的种子选日决定），
  // 有约 1/21 概率 Hard 落在 364 → 其后档位强制最小日=最大日=365、安全窗口退化为单点，
  // resolveReviewInterval 按设计返回 source='ideal'（无可调空间），会让「必须出现 load-balance」的断言偶发失败。
  // 放宽上限使各档安全窗口恒非退化（仍 >90 天且走按需长窗），断言确定。
  const onFixture = await makeLibrary('kn-f05-grade-on-', {
    loadBalance: true,
    reviewFuzz: false,
    maximumInterval: 1000,
  });
  try {
    const { repo, service, folder, now } = onFixture;
    const deckId = repo.zones.createContainer('review', 'Grade deck');
    await service.hierarchyChanged();
    const card = repo.create({ kind: 'cloze', parentId: folder.id, title: '长间隔' }).node;
    repo.save({ id: card.id, revision: 0, content: 'Q', answer: 'A' });
    service.register(card.id);
    service.setEnabled(card.id, true);
    repo.zones.moveCards('review', [card.id], deckId);
    await service.hierarchyChanged();
    const raw0 = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
    const seed = {
      ...raw0,
      state: 2,
      stability: 500,
      stabilityFast: 500,
      difficulty: 5,
      reps: 7,
      lapses: 0,
      lastReviewAt: new Date(now - 500 * DAY).toISOString(),
      dueAt: new Date(now).toISOString(),
    };
    repo.query('UPDATE review_cards SET state=?,stage=2,day_learning=0,due_at=? WHERE node_id=?').run(
      JSON.stringify(seed),
      now,
      card.id,
    );
    service.invalidate();
    const log = spyLoadSql(repo);
    const balancer = service.scheduling;
    const originalResolve = balancer.resolveReviewInterval.bind(balancer);
    const calls = [];
    balancer.resolveReviewInterval = (...args) => {
      const result = originalResolve(...args);
      calls.push({ nodeId: args[0], deckId: args[1], request: args[2], result });
      return result;
    };
    const snap = service.startDeck(deckId, 'cards');
    const preview = snap.item.preview.find(entry => entry.rating === 3);
    service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3 });
    const row = repo.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(card.id);
    const state = JSON.parse(row.state);
    assert.ok(state.scheduledDays > 90);
    const recorded = calls.filter(call => call.result.actualIntervalDays === state.finalIntervalDays && call.request.algorithmIntervalDays === state.scheduledDays);
    assert.ok(recorded.length > 0, '正常评价必须经过 LoadBalancer.resolveReviewInterval 同一规则');
    assert.ok(
      recorded.some(call => call.result.source === 'load-balance'),
      '长间隔正常评价应由负载均衡选日：' +
        JSON.stringify(
          calls.map(call => ({
            raw: call.request.algorithmIntervalDays,
            min: call.request.minimumDays,
            max: call.request.maximumDays,
            actual: call.result.actualIntervalDays,
            source: call.result.source,
          })),
        ) +
        ' final=' +
        state.finalIntervalDays +
        ' scheduled=' +
        state.scheduledDays +
        ' loadSQL=' +
        log.load.length +
        ' settingsLoadBalance=' +
        service.config().settings.loadBalance,
    );
    // 所有 >90 天且安全窗口非退化的调用都必须由负载均衡选日（上限 1000 下无退化单点窗口）
    const roomy = calls.filter(call => call.request.algorithmIntervalDays > 90 && call.request.minimumDays < call.request.maximumDays);
    assert.ok(roomy.length >= 1, '长间隔正常评价存在可调空间');
    assert.ok(roomy.every(call => call.result.source === 'load-balance'), '有可调空间的长间隔调用均走负载均衡选日');
    const rawAtDayStart = Math.round((Number(row.due_at) - dayStartMs(now, HOUR)) / DAY);
    assert.equal(state.finalIntervalDays, rawAtDayStart, '实际到期日与最终实际间隔一致');
    assert.equal(Number(row.due_at), preview.dueAt, '预览与实际写入使用同一规则');
    assert.ok(log.load.length >= 1, '>90 天正常评价执行按需负载 SQL');
    const loadWindow = offsetArgs(now, log.load[log.load.length - 1]);
    assert.ok(loadWindow[0] > 0 && loadWindow[1] > 100, '长间隔按需窄查而不跳过');
  } finally {
    onFixture.close();
  }

  // 批量重排：开启均衡与关闭均衡两条分支
  for (const loadBalance of [true, false]) {
    const fixture = await makeLibrary('kn-f05-reschedule-' + (loadBalance ? 'on-' : 'off-'), {
      loadBalance,
      reviewFuzz: false,
    });
    try {
      const { repo, service, folder, now } = fixture;
      const deckId = repo.zones.createContainer('review', 'Reschedule deck');
      await service.hierarchyChanged();
      const card = repo.create({ kind: 'cloze', parentId: folder.id, title: '重排长间隔' }).node;
      repo.save({ id: card.id, revision: 0, content: 'Q', answer: 'A' });
      service.register(card.id);
      service.setEnabled(card.id, true);
      repo.zones.moveCards('review', [card.id], deckId);
      await service.hierarchyChanged();
      const raw0 = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
      const seed = {
        ...raw0,
        state: 2,
        stability: 500,
        stabilityFast: 500,
        difficulty: 5,
        reps: 7,
        lapses: 0,
        scheduledDays: 20,
        finalIntervalDays: 20,
        lastReviewAt: new Date(now).toISOString(),
        dueAt: new Date(now).toISOString(),
      };
      repo.query('UPDATE review_cards SET state=?,stage=2,day_learning=0,due_at=? WHERE node_id=?').run(
        JSON.stringify(seed),
        now,
        card.id,
      );
      require('./seed-review-history.cjs')(repo, card.id, seed);
      service.invalidate();
      const log = spyLoadSql(repo);
      const balancer = service.scheduling;
      const originalResolve = balancer.resolveReviewInterval.bind(balancer);
      const calls = [];
      balancer.resolveReviewInterval = (...args) => {
        const result = originalResolve(...args);
        calls.push({ args, result });
        return result;
      };
      const changed = service.rescheduleCards(deckId);
      assert.equal(changed, 1);
      const row = repo.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(card.id);
      const state = JSON.parse(row.state);
      assert.equal(state.scheduledDays, 20, '重排不改写 FSRS 记忆状态字段 scheduledDays');
      assert.ok(state.algorithmIntervalDays > 90, '重排算法间隔 >90 天：' + state.algorithmIntervalDays);
      const roundedAlgorithmRaw = Math.max(1, Math.round(state.algorithmIntervalDays));
      assert.equal(
        state.algorithmRoundedDays,
        loadBalance ? Math.min(365, roundedAlgorithmRaw) : roundedAlgorithmRaw,
        loadBalance
          ? '开启均衡按最大间隔 365 截顶算法整数日（安全窗口口径）'
          : '关闭均衡算法整数日与实际间隔同源，不做最大间隔截顶',
      );
      assert.equal(
        new Date(state.algorithmDueAt).getTime(),
        offsetStudyDayStart(now, HOUR, state.algorithmRoundedDays),
        '算法到期日独立于实际调整',
      );
      assert.equal(new Date(state.dueAt).getTime(), Number(row.due_at));
      assert.equal(state.finalIntervalDays, studyDayInterval(now, Number(row.due_at), HOUR));
      if (loadBalance) {
        const [lower, upper] = constrainedFuzzBounds(state.algorithmIntervalDays, 1, 365);
        assert.ok(state.finalIntervalDays >= lower && state.finalIntervalDays <= upper, '重排实际日落在安全调整范围');
        assert.equal(log.load.length, 1, '重排长间隔按需查询一次真实负载');
        const loadWindow = offsetArgs(now, log.load[0]);
        assert.deepEqual(loadWindow, [Math.max(0, lower), upper + 1], '重排负载查询窗口为候选闭区间');
        assert.equal(calls.length, 1, '重排走同一 LoadBalancer.resolveReviewInterval 规则');
        assert.equal(calls[0].result.source, 'load-balance');
        assert.equal(calls[0].result.actualIntervalDays, state.finalIntervalDays);
        assert.equal(calls[0].args[2].baseNow, now);
        assert.equal(calls[0].args[2].maximumDays, 365);
        assert.equal(service.rescheduleCards(deckId), 0, '重复重排保持幂等（排除本卡旧桶）');
      } else {
        assert.equal(state.finalIntervalDays, Math.max(1, Math.round(state.algorithmIntervalDays)), '关闭均衡重排返回原值');
        assert.equal(state.algorithmRoundedDays, state.finalIntervalDays, '关闭均衡算法整数日与实际间隔同源');
        assert.equal(new Date(state.algorithmDueAt).getTime(), Number(row.due_at), '关闭均衡算法到期日与实际到期日一致');
        assert.equal(log.load.length, 0, '关闭均衡批量重排零负载 SQL');
        assert.equal(log.related.length, 0, '关闭均衡批量重排零关联 SQL');
        assert.equal(calls.length, 0, '关闭均衡批量重排不进入负载均衡选日');
        assert.equal(service.rescheduleCards(deckId), 0);
      }
    } finally {
      fixture.close();
    }
  }
});

test('F05-5 集中到期时短间隔保持安全范围、长间隔在范围内分散且不越界不限量', () => {
  const ctx = tempRepo('kn-f05-spread-');
  try {
    const now = new Date(2026, 11, 14, 12, 0, 0).getTime();
    const hour = HOUR;
    const folder = ctx.repo.create({ kind: 'folder', title: 'Spread' }).node;
    const cards = [];
    let n = 0;
    for (let off = 4; off <= 16; off++) {
      for (let j = 0; j < 6; j++) cards.push({ id: 'S' + n++, dueAt: offsetStudyDayStart(now, hour, off), now });
    }
    for (let off = 188; off <= 212; off++) {
      if (off === 199) continue;
      for (let j = 0; j < 6; j++) cards.push({ id: 'G' + n++, dueAt: offsetStudyDayStart(now, hour, off), now });
    }
    seedCards(ctx.repo, folder.id, cards);
    const log = spyLoadSql(ctx.repo);
    const { balancer } = loadBalancer(ctx.repo, { loadBalance: true, reviewFuzz: false });
    const shortResult = balancer.resolveReviewInterval('SHORT', 'review-deck:default', {
      algorithmIntervalDays: 10,
      minimumDays: 1,
      maximumDays: 365,
      baseNow: now,
      currentNow: now,
      reps: 7,
    });
    const [shortLo, shortHi] = constrainedFuzzBounds(10, 1, 365);
    assert.ok(shortResult.actualIntervalDays >= shortLo && shortResult.actualIntervalDays <= shortHi, '短间隔不越出安全范围');
    const longResult = balancer.resolveReviewInterval('LONG', 'review-deck:default', {
      algorithmIntervalDays: 200,
      minimumDays: 1,
      maximumDays: 365,
      baseNow: now,
      currentNow: now,
      reps: 7,
    });
    const [longLo, longHi] = constrainedFuzzBounds(200, 1, 365);
    assert.ok(longLo < 200 && longHi > 200);
    assert.ok(longHi - longLo > shortHi - shortLo, '长间隔安全调整范围更大');
    assert.equal(longResult.actualIntervalDays, 199, '长间隔在安全范围内分散到低负载空日');
    assert.ok(longResult.actualIntervalDays >= longLo && longResult.actualIntervalDays <= longHi);
    // 全部候选日都有负载时仍正常返回范围内日期（不设强制每日新增上限、不越界延期）
    seedCards(
      ctx.repo,
      folder.id,
      Array.from({ length: 6 }, (_, i) => ({ id: 'X' + i, dueAt: offsetStudyDayStart(now, hour, 199), now })),
    );
    const full = balancer.resolveReviewInterval('LONG', 'review-deck:default', {
      algorithmIntervalDays: 200,
      minimumDays: 1,
      maximumDays: 365,
      baseNow: now,
      currentNow: now,
      reps: 7,
    });
    const [fLo, fHi] = constrainedFuzzBounds(200, 1, 365);
    assert.ok(full.actualIntervalDays >= fLo && full.actualIntervalDays <= fHi);
    assert.ok(full.actualIntervalDays >= 188 && full.actualIntervalDays <= 212, '不越界延期也接受落在已占用安全日');
    assert.ok(log.load.length >= 1);
  } finally {
    ctx.close();
  }
});

test('F05-6 大库合成负载性能基线：长间隔按需窄查无全表/全未来扫描，短缓存热路径零SQL', () => {
  const ctx = tempRepo('kn-f05-perf-');
  try {
    const now = new Date(2026, 11, 14, 12, 0, 0).getTime();
    const hour = HOUR;
    const folder = ctx.repo.create({ kind: 'folder', title: 'Big' }).node;
    const total = 12000;
    const iso = new Date(now).toISOString();
    const insertNode = ctx.repo.db.prepare(
      `INSERT INTO nodes(id,parent_id,kind,title,content,answer,position,created_at,updated_at,folder_id,study_ready,push_ready)
       VALUES(?,?,'cloze',?,'q','a',?,?,?,?,1,1)`,
    );
    const insertCard = ctx.repo.db.prepare(
      `INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,updated_at,stage,enabled,review_deck_id,folder_id)
       VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6','{}',?,?,2,1,'review-deck:default',?)`,
    );
    const builtAt = Date.now();
    ctx.repo.transaction(() => {
      ctx.repo.db.exec('PRAGMA defer_foreign_keys=ON');
      for (let i = 0; i < total; i++) {
        const id = 'B' + i;
        const off = 70 + Math.floor(i / 10); // 10 张/天，覆盖 1200 个学习日
        insertNode.run(id, folder.id, 'T' + i, i, iso, iso, folder.id);
        insertCard.run(id, offsetStudyDayStart(now, hour, off), now, folder.id);
      }
    });
    const buildMs = Date.now() - builtAt;
    const log = spyLoadSql(ctx.repo, { countRows: true });
    const { balancer } = loadBalancer(ctx.repo, { loadBalance: true, reviewFuzz: false });
    // 冷短缓存
    const coldStart = process.hrtime.bigint();
    const cache = balancer.counts(now);
    const coldCacheMs = Number(process.hrtime.bigint() - coldStart) / 1e6;
    assert.equal(log.load.length, 1);
    const longTimes = [];
    let longResult;
    for (let i = 0; i < 60; i++) {
      log.scanned = 0;
      const begin = process.hrtime.bigint();
      longResult = balancer.resolveReviewInterval('F05', 'review-deck:default', {
        algorithmIntervalDays: 400,
        minimumDays: 1,
        maximumDays: 1000,
        baseNow: now,
        currentNow: now,
        reps: 7,
      });
      longTimes.push(Number(process.hrtime.bigint() - begin) / 1e6);
      assert.equal(log.scanned, 45, '长间隔仅扫描候选窗口 45 个学习日的聚合成行，而非全表 12000 张');
    }
    const [lo, hi] = constrainedFuzzBounds(400, 1, 1000);
    assert.deepEqual(offsetArgs(now, log.load[log.load.length - 1]), [lo, hi + 1]);
    assert.equal(log.load.length, 61, '60 次长窗查询各 1 次窄查，不从第 1 天预载、不扫全部未来');
    assert.equal(balancer.counts(now), cache, '长窗查询不污染短缓存');
    longTimes.sort((a, b) => a - b);
    const p50 = longTimes[Math.floor(longTimes.length * 0.5)];
    const p95 = longTimes[Math.floor(longTimes.length * 0.95)];
    assert.ok(p50 < 100, '长间隔按需查询耗时应在合理毫秒级：p50=' + p50.toFixed(3) + 'ms');
    // 短缓存热路径：零 SQL、与旧版一致
    const beforeHot = log.load.length;
    const hotTimes = [];
    for (let i = 0; i < 200; i++) {
      const begin = process.hrtime.bigint();
      balancer.resolveReviewInterval('F05', 'review-deck:default', {
        algorithmIntervalDays: 30,
        minimumDays: 1,
        maximumDays: 365,
        baseNow: now,
        currentNow: now,
        reps: 7,
      });
      hotTimes.push(Number(process.hrtime.bigint() - begin) / 1e6);
    }
    assert.equal(log.load.length, beforeHot, '短缓存热路径零负载 SQL');
    hotTimes.sort((a, b) => a - b);
    const hotP50 = hotTimes[Math.floor(hotTimes.length * 0.5)];
    console.log(
      `F05-PERF ${JSON.stringify({
        totalCards: total,
        buildMs,
        coldCacheMs: Number(coldCacheMs.toFixed(3)),
        longWindow: [lo, hi + 1],
        longRowsScanned: 45,
        longP50Ms: Number(p50.toFixed(3)),
        longP95Ms: Number(p95.toFixed(3)),
        longResult: longResult.actualIntervalDays,
        hotShortP50Ms: Number(hotP50.toFixed(3)),
        hotShortSql: log.load.length - beforeHot,
      })}`,
    );
  } finally {
    ctx.close();
  }
});

test('F05-7 原始间隔超过最大间隔的卡重排：关闭均衡算法/实际到期同源且到期相对逾期率为0，开启均衡按最大间隔截顶', async () => {
  // 复测验收 CONCERN-1：FSRS nextInterval 可返回超过 maximumInterval(365) 的原始间隔（stability=600）。
  // 修复前关闭均衡重排会把 algorithmRoundedDays/algorithmDueAt 截到 365 而实际到期仍按原始 600 天，
  // 到期时相对逾期率虚高为 (600-365)/365 ≈ 0.644；修复后关闭均衡算法日与实际日同源，到期时为 0。
  for (const loadBalance of [false, true]) {
    const fixture = await makeLibrary('kn-f05-overcap-' + (loadBalance ? 'on-' : 'off-'), {
      loadBalance,
      reviewFuzz: false,
      maximumInterval: 365,
    });
    try {
      const { repo, service, folder, now } = fixture;
      const deckId = repo.zones.createContainer('review', 'Overcap deck');
      await service.hierarchyChanged();
      const card = repo.create({ kind: 'cloze', parentId: folder.id, title: '超上限稳定卡' }).node;
      repo.save({ id: card.id, revision: 0, content: 'Q', answer: 'A' });
      service.register(card.id);
      service.setEnabled(card.id, true);
      repo.zones.moveCards('review', [card.id], deckId);
      await service.hierarchyChanged();
      const raw0 = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
      const lastReviewAt = now - 400 * DAY;
      const seed = {
        ...raw0,
        state: 2,
        stability: 600,
        stabilityFast: 600,
        difficulty: 5,
        reps: 7,
        lapses: 0,
        scheduledDays: 600,
        finalIntervalDays: 600,
        lastReviewAt: new Date(lastReviewAt).toISOString(),
        dueAt: new Date(now).toISOString(),
      };
      repo.query('UPDATE review_cards SET state=?,stage=2,day_learning=0,due_at=? WHERE node_id=?').run(
        JSON.stringify(seed),
        now,
        card.id,
      );
      require('./seed-review-history.cjs')(repo, card.id, seed);
      service.invalidate();
      const log = spyLoadSql(repo);
      assert.equal(service.rescheduleCards(deckId), 1);
      const row = repo.query('SELECT due_at,state FROM review_cards WHERE node_id=?').get(card.id);
      const state = JSON.parse(row.state);
      const dueAt = Number(row.due_at);
      const raw = state.algorithmIntervalDays;
      assert.ok(raw > 365, '该样本原始算法间隔超过最大间隔 365：' + raw);
      const roundedRaw = Math.max(1, Math.round(raw));
      const at = offset => offsetStudyDayStart(lastReviewAt, HOUR, offset);
      const interval = reviewStateInterval(state, dueAt, HOUR, 365, lastReviewAt);
      assert.ok(interval, '重排后状态显式带算法元数据，可解析三层');
      if (!loadBalance) {
        assert.equal(state.finalIntervalDays, roundedRaw, '关闭均衡实际间隔沿用基线原值（不截顶）');
        assert.equal(state.algorithmRoundedDays, roundedRaw, '关闭均衡算法整数日与实际间隔同源');
        assert.equal(dueAt, at(roundedRaw), '实际到期日=上次复习+原始取整间隔（沿用基线）');
        assert.equal(new Date(state.algorithmDueAt).getTime(), dueAt, '关闭均衡算法到期日与实际到期日一致');
        assert.equal(state.dueAt, state.algorithmDueAt);
        assert.equal(interval.algorithm.algorithmDays, roundedRaw);
        assert.equal(interval.algorithm.algorithmDueAt, dueAt);
        assert.equal(relativeOverdueRate(dueAt, interval, HOUR), 0, '到期时相对逾期率为 0，不再虚高');
        assert.equal(relativeOverdueRate(at(roundedRaw) - 1, interval, HOUR), 0);
        assert.equal(relativeOverdueRate(at(roundedRaw) + 3600000, interval, HOUR), 0, '到期日当天仍为 0');
        assert.equal(relativeOverdueRate(at(roundedRaw + 1), interval, HOUR), 1 / roundedRaw, '到期次日逾期 1 天/算法日');
        assert.equal(log.load.length, 0, '关闭均衡重排零负载 SQL');
        assert.equal(log.related.length, 0, '关闭均衡重排零关联 SQL');
        assert.equal(service.rescheduleCards(deckId), 0, '关闭均衡重排幂等');
      } else {
        // 开启均衡：按最大间隔 365 截顶（安全窗口既有口径），实际落点在安全窗口内且不晚于算法到期日
        const [lower, upper] = constrainedFuzzBounds(raw, 1, 365);
        assert.equal(interval.algorithm.algorithmDays, 365, '开启均衡算法整数日按最大间隔截顶');
        assert.equal(state.algorithmRoundedDays, 365);
        assert.equal(new Date(state.algorithmDueAt).getTime(), at(365));
        assert.equal(state.finalIntervalDays, studyDayInterval(lastReviewAt, dueAt, HOUR));
        assert.equal(dueAt, at(state.finalIntervalDays));
        assert.ok(state.finalIntervalDays >= lower && state.finalIntervalDays <= upper, '实际落点在安全窗口内');
        assert.ok(state.finalIntervalDays <= 365, '开启均衡实际间隔同样不超过最大间隔 365');
        assert.ok(dueAt <= new Date(state.algorithmDueAt).getTime(), '实际到期不晚于算法到期');
        assert.equal(relativeOverdueRate(dueAt, interval, HOUR), 0);
        assert.equal(log.load.length, 1, '开启均衡重排一次按需负载查询');
        assert.equal(log.related.length, 1, '开启均衡重排一次关联查询');
        assert.equal(service.rescheduleCards(deckId), 0, '开启均衡重排幂等');
      }
    } finally {
      fixture.close();
    }
  }
});

test('F05-8 重排排除自身旧桶只对参与负载统计（enabled=1 AND eligible=1 AND stage=2）的卡生效', async () => {
  // 复测验收 CONCERN-3：rescheduleCards 取数 SQL 沿用基线不按 eligible 过滤，但 queryLoadBalanceCounts
  // 只统计 enabled=1 AND eligible=1 AND stage=2；eligible=0 的卡未计入负载，不得再扣减他人负载 1 张。
  const fixture = await makeLibrary('kn-f05-exclude-eligible-', {
    loadBalance: true,
    reviewFuzz: false,
    maximumInterval: 365,
  });
  try {
    const { repo, service, folder, now } = fixture;
    const deckId = repo.zones.createContainer('review', 'Eligible deck');
    await service.hierarchyChanged();
    const ids = [];
    for (const title of ['参与统计', '不参与统计']) {
      const card = repo.create({ kind: 'cloze', parentId: folder.id, title }).node;
      repo.save({ id: card.id, revision: 0, content: 'Q' + title, answer: 'A' });
      service.register(card.id);
      service.setEnabled(card.id, true);
      repo.zones.moveCards('review', [card.id], deckId);
      ids.push(card.id);
    }
    await service.hierarchyChanged();
    const [eligibleCard, ineligibleCard] = ids;
    const raw0 = JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(eligibleCard).state);
    const seed = {
      ...raw0,
      state: 2,
      stability: 500,
      stabilityFast: 500,
      difficulty: 5,
      reps: 7,
      lapses: 0,
      scheduledDays: 20,
      finalIntervalDays: 20,
      lastReviewAt: new Date(now).toISOString(),
      dueAt: new Date(now).toISOString(),
    };
    for (const id of ids) {
      repo.query('UPDATE review_cards SET state=?,stage=2,day_learning=0,due_at=?,revision=revision+1 WHERE node_id=?').run(
        JSON.stringify(seed),
        now,
        id,
      );
      require('./seed-review-history.cjs')(repo, id, seed);
    }
    repo.query('UPDATE review_cards SET eligible=1 WHERE node_id=?').run(eligibleCard);
    repo.query('UPDATE review_cards SET eligible=0 WHERE node_id=?').run(ineligibleCard);
    service.invalidate();
    const counted = repo
      .query('SELECT count(*) AS c FROM review_cards WHERE enabled=1 AND eligible=1 AND stage=2 AND due_at=?')
      .get(now);
    assert.equal(Number(counted.c), 1, '负载统计口径（queryLoadBalanceCounts）下旧桶仅 1 张卡计入');
    const balancer = service.scheduling;
    const originalResolve = balancer.resolveReviewInterval.bind(balancer);
    const calls = new Map();
    balancer.resolveReviewInterval = (...args) => {
      const result = originalResolve(...args);
      calls.set(String(args[0]), { excludeDueAt: args[2].excludeDueAt, source: result.source });
      return result;
    };
    assert.equal(service.rescheduleCards(deckId), 2, '重排范围沿用基线（不按 eligible 过滤）');
    assert.equal(calls.size, 2);
    assert.equal(calls.get(eligibleCard).excludeDueAt, now, 'eligible=1 的卡才排除自身旧到期桶');
    const ineligibleExclude = calls.get(ineligibleCard).excludeDueAt;
    assert.ok(
      ineligibleExclude === null || ineligibleExclude === undefined,
      'eligible=0 的卡未计入负载统计，不得扣减他人负载：' + String(ineligibleExclude),
    );
    assert.ok(calls.get(eligibleCard).source === 'load-balance');
  } finally {
    fixture.close();
  }
});

test('长间隔重排保留缺历史、已撤销、无效日期与缺快轨卡的原始状态', async () => {
  const fixture = await makeLibrary('kn-history-load-', { loadBalance: true });
  const { repo, service, folder, now } = fixture;
  const read = id => repo.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
  try {
    const ids = {};
    const last = now - DAY;
    for (const kind of ['good', 'missing', 'undone', 'invalidDate', 'noFast']) {
      const { id } = repo.create({ kind: 'cloze', parentId: folder.id, title: kind }).node;
      ids[kind] = id;
      repo.save({ id, revision: 0, content: 'Q', answer: 'A' });
      service.register(id);
      service.setEnabled(id, true);
      const state = {
        ...JSON.parse(read(id).state), state: 2, reps: 2, difficulty: 5, stability: 180,
        dueAt: kind === 'invalidDate' ? '2027-02-30T04:00:00.000Z' : new Date(now).toISOString(),
        lastReviewAt: new Date(last).toISOString(),
      };
      delete state.stabilityFast;
      const version = kind === 'noFast' ? 7 : 6;
      repo.query('UPDATE review_cards SET stage=2,state=?,due_at=?,last_review_at=?,algorithm_version=? WHERE node_id=?')
        .run(JSON.stringify(state), now, last, 'ts-fsrs/6.0.0:FSRS-' + version, id);
      if (kind !== 'missing') require('./seed-review-history.cjs')(repo, id, state);
      if (kind === 'undone') repo.query('UPDATE review_log SET undone_at=? WHERE node_id=? AND reviewed_at=?').run(now, id, last - DAY);
    }
    service.invalidate();
    const held = [ids.missing, ids.undone, ids.invalidDate, ids.noFast];
    const snapshots = held.map(read);
    assert.equal(service.cardInfo({ id: ids.missing }).memoryGap, 'history-gap');
    assert.equal(service.cardInfo({ id: ids.undone }).memoryGap, 'history-gap');
    assert.equal(service.cardInfo({ id: ids.noFast }).memoryGap, 'missing-fast');
    assert.equal(service.rescheduleCards(null), 1);
    const row = read(ids.good);
    const state = JSON.parse(row.state);
    assert.ok(state.algorithmIntervalDays > 100);
    assert.equal(Date.parse(state.algorithmDueAt), offsetStudyDayStart(last, HOUR, state.algorithmRoundedDays));
    assert.equal(Date.parse(state.dueAt), Number(row.due_at));
    assert.equal(service.rescheduleCards(null), 0);
    assert.deepEqual(held.map(read), snapshots);
    // 模型间隔变化后，均衡仍可能落到同一实际日，不能留下旧的逾期基准。
    repo.query('UPDATE review_cards SET state=? WHERE node_id=?').run(
      JSON.stringify({ ...state, algorithmRoundedDays: 10, algorithmIntervalDays: 10, algorithmDueAt: new Date(now).toISOString() }),
      ids.good,
    );
    service.invalidate();
    assert.equal(service.rescheduleCards(null), 1);
    assert.deepEqual(JSON.parse(read(ids.good).state), state);
    assert.equal(service.rescheduleCards(null), 0);
    assert.deepEqual(held.map(read), snapshots);
  } finally {
    fixture.close();
  }
});

test('均衡批量重排跨 128 张分页短间隔优先、同档按卡号，反转物理行序不改变结果', async () => {
  const fixture = await makeLibrary('kn-stable-reschedule-', { loadBalance: true });
  const { repo, service, now, folder } = fixture;
  try {
    const initial = new Map();
    const gaps = new Set();
    const read = () => repo.query('SELECT node_id,state,due_at FROM review_cards ORDER BY node_id').all();
    const reset = repo.query('UPDATE review_cards SET state=?,stage=2,due_at=? WHERE node_id=?');
    repo.transaction(() => {
      for (let i = 0; i < 259; i++) {
        const id = repo.create({ kind: 'cloze', parentId: folder.id, title: 'Q' + i, content: 'Q', answer: 'A' }).node.id;
        service.register(id);
        service.setEnabled(id, true);
        const state = {
          ...JSON.parse(repo.query('SELECT state FROM review_cards WHERE node_id=?').get(id).state),
          state: 2, reps: 2, difficulty: 5, stability: i % 2 ? 180 : 20,
          dueAt: new Date(now), lastReviewAt: new Date(now - DAY),
        };
        initial.set(id, JSON.stringify(state));
        reset.run(initial.get(id), now, id);
        if (i % 128 === 0) gaps.add(id);
        else require('./seed-review-history.cjs')(repo, id, state);
      }
    });
    const calls = [];
    const pool = service.scheduling;
    const resolve = pool.resolveReviewInterval.bind(pool);
    pool.resolveReviewInterval = (id, deck, request) => {
      calls.push({ id, day: request.currentNow });
      return resolve(id, deck, request);
    };
    const run = () => {
      calls.length = 0;
      service.invalidate();
      assert.equal(service.rescheduleCards(null), 256);
      const result = read();
      for (const { node_id, state } of result) if (gaps.has(node_id)) assert.equal(state, initial.get(node_id));
      return result;
    };
    const first = run();
    repo.transaction(() => {
      repo.query('UPDATE review_cards SET rowid=1000000-rowid').run();
      for (const [id, state] of initial) reset.run(state, now, id);
    });
    const second = run();
    assert.equal(second.filter((r, i) => r.due_at !== first[i].due_at).length, 0);
    assert.deepEqual(second, first);
    const byInterval = first.filter(r => !gaps.has(r.node_id))
      .sort((a,b) => JSON.parse(a.state).algorithmIntervalDays - JSON.parse(b.state).algorithmIntervalDays);
    assert.deepEqual(calls.map(c => c.id), byInterval.map(r => r.node_id));
    assert.equal(service.rescheduleCards(null), 0);
    assert.deepEqual(read(), second);
    assert.ok(calls.every(c => c.day === dayStartMs(now, HOUR)));
  } finally {
    fixture.close();
  }
});
