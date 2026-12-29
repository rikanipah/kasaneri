/** 待办实际落日：共享 Rust 入口与旧 src/reading/actual-due.ts 规则（星期按 UTC）逐例差分。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  actualTodoDue,
  constrainedFuzzBounds,
  getRustCore,
  offsetStudyDayStart,
  studyDayInterval,
} = require('../dist/storage-test.cjs');

const DAY = 86400000;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;
const core = getRustCore();
assert.ok(core, '必须加载共享 Rust 核心');

const utcWeekday = ms => (new Date(ms).getUTCDay() + 6) % 7;
const stableRandom = seed => core.stableRandom(seed);

/** 旧 src/reading/actual-due.ts 的规则基线；按验收要求，星期固定按 UTC 计算。 */
function baselineActualTodoDue({ settings, repository }, id, cycle) {
  const { at, due, priority, days, action, count } = cycle;
  const hour = settings.dayStartHour;
  const ideal = studyDayInterval(at, due, hour);
  if (ideal < 3) return due;
  const capacity = settings.shareEasyDays ? settings.easyDays : settings.readingEasyDays;
  const idealWeekday = utcWeekday(due);
  if (!settings.readingFuzz && (capacity[idealWeekday] ?? 1) >= 1) return due;
  const [lower, upper] = constrainedFuzzBounds(days[priority], 1, MAX_SAFE);
  const first = Math.max(2, lower, ideal - 14);
  const last = Math.min(upper, ideal + 14);
  if (first >= last) return due;
  const date = offset => offsetStudyDayStart(at, hour, offset);
  const loads = new Map();
  for (const bucket of repository.reading.readingLoads(id, date(first), date(last + 1))) {
    const offset = studyDayInterval(at, bucket.due, hour);
    loads.set(offset, (loads.get(offset) ?? 0) + bucket.count);
  }
  let lightest = Infinity;
  const candidates = [];
  for (let offset = first; offset <= last; offset++) {
    const actual = date(offset);
    if (!Number.isSafeInteger(actual)) continue;
    const weekday = utcWeekday(actual);
    const pressure = ((loads.get(offset) ?? 0) + 1) / capacity[weekday];
    if (pressure < lightest) {
      lightest = pressure;
      candidates.length = 0;
    }
    if (pressure === lightest) candidates.push(actual);
  }
  const seed = [id, action, count, due].join('|');
  return candidates[Math.floor(stableRandom(seed) * candidates.length)] ?? due;
}

function makeSettings(overrides = {}) {
  return {
    dayStartHour: 4,
    readingFuzz: true,
    shareEasyDays: true,
    easyDays: Array(7).fill(1),
    readingEasyDays: Array(7).fill(1),
    ...overrides,
  };
}

function makeCycle({ at, hour = 4, ideal, due, days, priority = 5, action = 'read', count = 1 }) {
  return {
    at,
    due: due ?? offsetStudyDayStart(at, hour, ideal),
    priority,
    days: days ?? Array(11).fill(Math.max(1, ideal)),
    action,
    count,
  };
}

/** 模拟 readingLoads(id,start,end) 按学习日聚合返回 {due,count}，并记录查询窗口。 */
function makeMockRepository({ at, hour, loadByOffset = new Map() }) {
  const calls = [];
  const repository = {
    reading: {
      readingLoads(id, start, end) {
        const rows = [];
        const first = studyDayInterval(at, start, hour);
        const last = studyDayInterval(at, end - 1, hour);
        for (let offset = first; offset <= last; offset++) {
          const count = loadByOffset.get(offset) ?? 0;
          if (count <= 0) continue;
          const due = offsetStudyDayStart(at, hour, offset);
          if (due >= start && due < end) rows.push({ due, count });
        }
        calls.push({ id, start, end, rows });
        return rows;
      },
    },
  };
  return { repository, calls };
}

test('短间隔不读负载，关闭抖动时正常日严格落算法到期日', () => {
  const at = Date.UTC(2026, 11, 28, 4);
  const hour = 4;
  for (const ideal of [0, 1, 2]) {
    const due = offsetStudyDayStart(at, hour, ideal);
    const mock = makeMockRepository({ at, hour, loadByOffset: new Map([[ideal, 999]]) });
    const ctx = { settings: makeSettings(), repository: mock.repository };
    const cycle = makeCycle({ at, hour, ideal, due, days: Array(11).fill(Math.max(1, ideal)) });
    assert.equal(actualTodoDue(ctx, `short-${ideal}`, cycle), due);
    assert.equal(baselineActualTodoDue(ctx, `short-${ideal}`, cycle), due);
    assert.equal(mock.calls.length, 0, '短间隔不得读取负载');
  }

  const ideal = 10;
  const due = offsetStudyDayStart(at, hour, ideal);
  const mock = makeMockRepository({ at, hour });
  const ctx = {
    settings: makeSettings({ readingFuzz: false, shareEasyDays: true }),
    repository: mock.repository,
  };
  const cycle = makeCycle({ at, hour, ideal, due, days: Array(11).fill(ideal) });
  assert.ok((ctx.settings.easyDays[utcWeekday(due)] ?? 1) >= 1);
  assert.equal(actualTodoDue(ctx, 'fuzz-off', cycle), due);
  assert.equal(baselineActualTodoDue(ctx, 'fuzz-off', cycle), due);
  assert.equal(mock.calls.length, 0, '关闭抖动且正常日不得读取负载');
});

test('关闭抖动遇轻松日仍避让，共用与独立轻松日取对应配置', () => {
  const at = Date.UTC(2026, 11, 28, 4);
  const hour = 4;
  const ideal = 10;
  const due = offsetStudyDayStart(at, hour, ideal);
  const easyWeekday = utcWeekday(due);
  const easy = Array(7).fill(1);
  easy[easyWeekday] = 0.25;
  const independent = Array(7).fill(1);
  independent[(easyWeekday + 2) % 7] = 0.25;
  const cycle = makeCycle({ at, hour, ideal, due, days: Array(11).fill(ideal) });

  let mock = makeMockRepository({ at, hour });
  let ctx = {
    settings: makeSettings({
      readingFuzz: false,
      shareEasyDays: true,
      easyDays: easy,
      readingEasyDays: independent,
    }),
    repository: mock.repository,
  };
  let result = actualTodoDue(ctx, 'avoid-shared', cycle);
  assert.notEqual(result, due);
  assert.notEqual(utcWeekday(result), easyWeekday);
  assert.equal(mock.calls.length, 1);
  assert.equal(result, baselineActualTodoDue(ctx, 'avoid-shared', cycle));
  assert.equal(mock.calls[0].id, 'avoid-shared');

  mock = makeMockRepository({ at, hour });
  ctx = {
    settings: makeSettings({
      readingFuzz: false,
      shareEasyDays: false,
      easyDays: easy,
      readingEasyDays: independent,
    }),
    repository: mock.repository,
  };
  result = actualTodoDue(ctx, 'fixed-independent', cycle);
  assert.equal(result, due);
  assert.equal(result, baselineActualTodoDue(ctx, 'fixed-independent', cycle));
  assert.equal(mock.calls.length, 0);

  const independentEasy = Array(7).fill(1);
  independentEasy[easyWeekday] = 0.5;
  mock = makeMockRepository({ at, hour });
  ctx = {
    settings: makeSettings({
      readingFuzz: false,
      shareEasyDays: false,
      easyDays: Array(7).fill(1),
      readingEasyDays: independentEasy,
    }),
    repository: mock.repository,
  };
  result = actualTodoDue(ctx, 'avoid-independent', cycle);
  assert.notEqual(result, due);
  assert.notEqual(utcWeekday(result), easyWeekday);
  assert.equal(mock.calls.length, 1);
  assert.equal(result, baselineActualTodoDue(ctx, 'avoid-independent', cycle));
});

test('±14 天窗口夹取与 first >= last 直接落算法到期日', () => {
  const at = Date.UTC(2026, 0, 1, 4);
  const hour = 4;
  const ideal = 500;
  const due = offsetStudyDayStart(at, hour, ideal);
  const date = offset => offsetStudyDayStart(at, hour, offset);
  const [lower, upper] = constrainedFuzzBounds(500, 1, MAX_SAFE);
  assert.ok(lower < ideal - 14 && upper > ideal + 14, '构造的抖动区间应宽于单侧 14 天');
  const first = Math.max(2, lower, ideal - 14);
  const last = Math.min(upper, ideal + 14);
  assert.equal(first, ideal - 14);
  assert.equal(last, ideal + 14);

  const ctxFor = loadByOffset => {
    const mock = makeMockRepository({ at, hour, loadByOffset });
    return { mock, ctx: { settings: makeSettings(), repository: mock.repository } };
  };
  const highExcept = skip => {
    const map = new Map();
    for (let offset = first; offset <= last; offset++) {
      if (offset !== skip) map.set(offset, 100);
    }
    return map;
  };
  const cycle = makeCycle({ at, hour, ideal, due, days: Array(11).fill(500) });

  let { mock, ctx } = ctxFor(highExcept(last));
  assert.equal(actualTodoDue(ctx, 'plus14', cycle), date(last));
  assert.equal(mock.calls.length, 1);
  assert.equal(baselineActualTodoDue(ctx, 'plus14', cycle), date(last));
  assert.equal(mock.calls[0].id, 'plus14');
  assert.equal(mock.calls[0].start, date(first));
  assert.equal(mock.calls[0].end, date(last + 1));

  ({ mock, ctx } = ctxFor(highExcept(first)));
  assert.equal(actualTodoDue(ctx, 'minus14', cycle), date(first));
  assert.equal(baselineActualTodoDue(ctx, 'minus14', cycle), date(first));

  const insideHigh = new Map();
  for (let offset = first; offset <= last; offset++) insideHigh.set(offset, 100);
  ({ mock, ctx } = ctxFor(insideHigh));
  const chosen = actualTodoDue(ctx, 'clamped', cycle);
  const chosenOffset = studyDayInterval(at, chosen, hour);
  assert.ok(chosenOffset >= first && chosenOffset <= last, `不得越过 ±14 天窗口：${chosenOffset}`);
  assert.equal(chosen, baselineActualTodoDue(ctx, 'clamped', cycle));

  const ideal3 = 3;
  const due3 = date(ideal3);
  const [l3, u3] = constrainedFuzzBounds(3, 1, MAX_SAFE);
  const f3 = Math.max(2, l3, ideal3 - 14);
  const last3 = Math.min(u3, ideal3 + 14);
  assert.equal(f3, 2);
  const map3 = new Map();
  for (let offset = f3; offset <= last3; offset++) {
    if (offset !== 2) map3.set(offset, 100);
  }
  ({ mock, ctx } = ctxFor(map3));
  const cycle3 = makeCycle({ at, hour, ideal: ideal3, due: due3, days: Array(11).fill(3) });
  assert.equal(actualTodoDue(ctx, 'min2', cycle3), date(2));
  assert.equal(baselineActualTodoDue(ctx, 'min2', cycle3), date(2));

  const farDue = date(100);
  ({ mock, ctx } = ctxFor(new Map()));
  const farCycle = makeCycle({ at, hour, ideal: 100, due: farDue, days: Array(11).fill(1) });
  assert.equal(actualTodoDue(ctx, 'collapsed', farCycle), farDue);
  assert.equal(baselineActualTodoDue(ctx, 'collapsed', farCycle), farDue);
  assert.equal(mock.calls.length, 0);
});

test('并列最轻日按稳定种子确定性抽样，同学习日不同时刻结果一致', () => {
  const at = Date.UTC(2026, 11, 28, 4);
  const hour = 4;
  const ideal = 10;
  const due = offsetStudyDayStart(at, hour, ideal);
  const date = offset => offsetStudyDayStart(at, hour, offset);
  const [lower, upper] = constrainedFuzzBounds(10, 1, MAX_SAFE);
  const first = Math.max(2, lower, ideal - 14);
  const last = Math.min(upper, ideal + 14);
  assert.ok(first < last);
  const candidates = [];
  for (let offset = first; offset <= last; offset++) candidates.push(date(offset));
  const seedPick = (id, action, count, dueAt, list) => {
    const seed = [id, action, count, dueAt].join('|');
    return list[Math.floor(stableRandom(seed) * list.length)];
  };

  for (const [id, action, count] of [
    ['a', 'read', 1],
    ['b', 'later', 2],
    ['card-xyz', 'read', 7],
    ['tie', 'later', 11],
  ]) {
    const mock = makeMockRepository({ at, hour });
    const ctx = { settings: makeSettings(), repository: mock.repository };
    const cycle = makeCycle({ at, hour, ideal, due, action, count, days: Array(11).fill(ideal) });
    const expected = seedPick(id, action, count, due, candidates);
    const actual = actualTodoDue(ctx, id, cycle);
    assert.equal(actual, expected);
    assert.equal(actual, baselineActualTodoDue(ctx, id, cycle));
    assert.equal(actualTodoDue(ctx, id, cycle), actual, '重复调用应稳定');

    const shiftedAt = at + 11 * 3600000; // 同一 UTC 学习日 15:00
    const shiftedMock = makeMockRepository({ at: shiftedAt, hour });
    const shiftedCtx = { settings: makeSettings(), repository: shiftedMock.repository };
    const shiftedCycle = makeCycle({
      at: shiftedAt,
      hour,
      ideal,
      due,
      action,
      count,
      days: Array(11).fill(ideal),
    });
    assert.equal(actualTodoDue(shiftedCtx, id, shiftedCycle), actual);
  }

  const specialOffset = first + 1;
  const specialWeekday = utcWeekday(date(specialOffset));
  const easyDays = Array(7).fill(1);
  easyDays[specialWeekday] = 0.5;
  const loadByOffset = new Map();
  for (let offset = first; offset <= last; offset++) {
    if (offset !== specialOffset) loadByOffset.set(offset, 1);
  }
  const mock = makeMockRepository({ at, hour, loadByOffset });
  const ctx = {
    settings: makeSettings({ easyDays, readingEasyDays: easyDays }),
    repository: mock.repository,
  };
  const cycle = makeCycle({ at, hour, ideal, due, days: Array(11).fill(ideal) });
  const expected = seedPick('tie-pressure', 'read', 1, due, candidates);
  assert.equal(actualTodoDue(ctx, 'tie-pressure', cycle), expected);
  assert.equal(baselineActualTodoDue(ctx, 'tie-pressure', cycle), expected);
});

test('跨日/跨年窗口按天聚合查询负载，UTC 星期不受本地时区影响', () => {
  const at = Date.UTC(2026, 11, 28, 4);
  const hour = 4;
  const ideal = 20;
  const due = offsetStudyDayStart(at, hour, ideal);
  const date = offset => offsetStudyDayStart(at, hour, offset);
  const [lower, upper] = constrainedFuzzBounds(20, 1, MAX_SAFE);
  const first = Math.max(2, lower, ideal - 14);
  const last = Math.min(upper, ideal + 14);
  assert.equal(new Date(date(first)).getUTCFullYear(), 2027);
  assert.equal(new Date(date(last)).getUTCFullYear(), 2027);

  const loadByOffset = new Map();
  for (let offset = first; offset <= last; offset++) loadByOffset.set(offset, 40);
  loadByOffset.set(ideal + 1, 3);
  const mock = makeMockRepository({ at, hour, loadByOffset });
  const ctx = { settings: makeSettings(), repository: mock.repository };
  const cycle = makeCycle({ at, hour, ideal, due, days: Array(11).fill(ideal) });
  const result = actualTodoDue(ctx, 'cross-year', cycle);
  assert.equal(result, date(ideal + 1));
  assert.equal(mock.calls.length, 1);
  assert.equal(baselineActualTodoDue(ctx, 'cross-year', cycle), result);
  assert.deepEqual(
    { id: mock.calls[0].id, start: mock.calls[0].start, end: mock.calls[0].end },
    { id: 'cross-year', start: date(first), end: date(last + 1) },
  );
  assert.equal(mock.calls[0].rows.length, last - first + 1, 'readingLoads 应按天聚合返回窗口内负载');
  assert.ok(
    mock.calls[0].rows.every(row => row.count > 0 && row.due === date(studyDayInterval(at, row.due, hour))),
  );

  const oldTz = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    const tzAt = Date.UTC(2026, 11, 28, 4); // 本地周日 23:00，UTC 周一 04:00
    const tzDue = offsetStudyDayStart(tzAt, 4, 10); // 本地周三 23:00，UTC 周四 04:00
    assert.equal(utcWeekday(tzDue), 3);
    assert.equal((new Date(tzDue).getDay() + 6) % 7, 2, '时区夹具应使本地星期与 UTC 不同');
    const tzCycle = makeCycle({ at: tzAt, hour: 4, ideal: 10, due: tzDue });

    const utcEasy = Array(7).fill(1);
    utcEasy[3] = 0.25;
    let tzMock = makeMockRepository({ at: tzAt, hour: 4 });
    let tzCtx = {
      settings: makeSettings({ readingFuzz: false, easyDays: utcEasy, readingEasyDays: utcEasy }),
      repository: tzMock.repository,
    };
    let tzResult = actualTodoDue(tzCtx, 'utc-easy', tzCycle);
    assert.notEqual(tzResult, tzDue);
    assert.notEqual(utcWeekday(tzResult), 3);
    assert.equal(tzMock.calls.length, 1);
    assert.equal(tzResult, baselineActualTodoDue(tzCtx, 'utc-easy', tzCycle));

    const localEasy = Array(7).fill(1);
    localEasy[2] = 0.25;
    tzMock = makeMockRepository({ at: tzAt, hour: 4 });
    tzCtx = {
      settings: makeSettings({ readingFuzz: false, easyDays: localEasy, readingEasyDays: localEasy }),
      repository: tzMock.repository,
    };
    tzResult = actualTodoDue(tzCtx, 'local-easy', tzCycle);
    assert.equal(tzResult, tzDue, 'UTC 星期四正常时必须严格落算法到期日');
    assert.equal(tzMock.calls.length, 0);
  } finally {
    if (oldTz === undefined) delete process.env.TZ;
    else process.env.TZ = oldTz;
  }
});

test('确定性随机差分：参数网格与旧规则（UTC 星期）完全一致', () => {
  const random = seed => core.stableRandom(seed);
  const pick = (seed, values) => values[Math.floor(random(seed) * values.length) % values.length];
  const hours = [0, 3, 4, 12, 23];
  const ideals = [0, 1, 2, 3, 4, 5, 7, 10, 15, 20, 30, 60, 200, 500];
  const capacities = [1, 0.75, 0.5, 0.25, 1.5];
  const actions = ['read', 'later'];
  const base = Date.UTC(2025, 11, 20, 0);

  for (let i = 0; i < 300; i++) {
    const key = `case-${i}`;
    const hour = pick(`${key}:hour`, hours);
    const at = base + Math.floor(random(`${key}:at`) * 800) * DAY + Math.floor(random(`${key}:atms`) * DAY);
    const ideal = pick(`${key}:ideal`, ideals);
    const due = offsetStudyDayStart(at, hour, ideal);
    const priority = Math.floor(random(`${key}:priority`) * 11) % 11;
    const intervalChoices = [Math.max(1, ideal), Math.max(1, ideal + 1), Math.max(1, ideal - 1), 500, 1, 2.5];
    const days = Array.from({ length: 11 }, (_, p) =>
      p === priority ? pick(`${key}:v`, intervalChoices) : 1 + random(`${key}:d${p}`) * 40,
    );
    const action = pick(`${key}:action`, actions);
    const count = 1 + Math.floor(random(`${key}:count`) * 20);
    const readingFuzz = random(`${key}:fuzz`) < 0.65;
    const shareEasyDays = random(`${key}:share`) < 0.5;
    const makeCapacity = tag =>
      Array.from({ length: 7 }, (_, d) => pick(`${key}:${tag}${d}`, capacities));
    const easyDays = makeCapacity('e');
    const readingEasyDays = makeCapacity('r');
    const loadByOffset = new Map();
    const offsets = new Set([-3, -2, -1, 0, 1, 2, 3]);
    for (let offset = Math.max(0, ideal - 18); offset <= ideal + 18; offset++) offsets.add(offset);
    for (const offset of offsets) {
      const roll = random(`${key}:load${offset}`);
      if (roll < 0.35) {
        loadByOffset.set(offset, 1 + Math.floor(random(`${key}:lc${offset}`) * 6));
      }
    }
    const settings = makeSettings({
      dayStartHour: hour,
      readingFuzz,
      shareEasyDays,
      easyDays,
      readingEasyDays,
    });
    const cycle = makeCycle({ at, hour, ideal, due, days, priority, action, count });
    const mock = makeMockRepository({ at, hour, loadByOffset });
    const baselineMock = makeMockRepository({ at, hour, loadByOffset });
    const actual = actualTodoDue({ settings, repository: mock.repository }, key, cycle);
    const expected = baselineActualTodoDue({ settings, repository: baselineMock.repository }, key, cycle);
    assert.equal(actual, expected, `case ${i} mismatch`);
    assert.ok(Number.isSafeInteger(actual));
    assert.equal(mock.calls.length, baselineMock.calls.length, `case ${i} load read parity`);
    assert.ok(mock.calls.length <= 1);
    if (mock.calls.length === 1) {
      assert.equal(mock.calls[0].start, baselineMock.calls[0].start, `case ${i} window start`);
      assert.equal(mock.calls[0].end, baselineMock.calls[0].end, `case ${i} window end`);
    }
  }
});
