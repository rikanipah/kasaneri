const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, copyFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve, dirname } = require('node:path');
const { spawnSync } = require('node:child_process');

const guard = resolve('scripts/check-platform-guard.mjs');

function makeFixture(t, baseline) {
  const root = mkdtempSync(join(tmpdir(), 'platform-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const kndroid = join(root, 'kndroid');
  const put = (base, name, text) => {
    const file = join(base, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  put(root, 'scripts/platform-guard-baseline.mjs', baseline);
  put(
    root,
    'mobile/offline-engine-entry.ts',
    'const scheduler = DefaultScheduler;\nexport function run(ids: string[]) {\n' +
      '  // computeInterval SELECT id FROM nodes 仅注释示例\n' +
      '  return ids.length;\n}\n',
  );
  put(
    kndroid,
    'tools/mobile/engine/offline-engine-entry.ts',
    'export function run(native: any, ids: string[]) {\n' +
      '  for (const id of ids) {\n    native.scaleCardGet(id);\n  }\n' +
      '  while (hasMore) {\n    native.scaleFsrs6TrainingCursor("all", 0, 0, 100);\n  }\n}\n',
  );
  put(kndroid, 'web/src/app.ts', 'export const title = "卡片";\n');
  put(
    kndroid,
    'app/src/main/java/com/incremental/reading/Foo.kt',
    'package com.incremental.reading\nfun load(raw: String) = JSONObject(raw)\n',
  );
  put(kndroid, 'app/src/main/java/com/incremental/reading/sub/Bar.kt', 'package com.incremental.reading\nfun other() = 1\n');
  return { root, kndroid, put };
}

const BASE_BASELINE = `export const LOOP_SAFE_BRIDGE_METHODS = new Set(['scaleFsrs6TrainingCursor', 'scaleFsrs6RescheduleBatch']);
export const LOOP_BRIDGE_BASELINE = {
  'kndroid/tools/mobile/engine/offline-engine-entry.ts': { scaleCardGet: 1 },
};
export const PLATFORM_BUSINESS_BASELINE = {
  'kasaneri/mobile/offline-engine-entry.ts': { scheduling: 1 },
};
export const SNAPSHOT_PARSE_BUDGET = { 'Foo.kt': 1 };
`;

test('平台架构守卫：正例通过，循环逐卡跨桥按文件与方法棘轮拦截', t => {
  const { root, kndroid, put } = makeFixture(t, BASE_BASELINE);
  const run = (extraEnv = {}) =>
    spawnSync(process.execPath, [guard, root, kndroid], {
      encoding: 'utf8',
      env: { ...process.env, KNDROID_DIR: '', ...extraEnv },
    });

  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /存量逐卡跨桥 1 处/);
  assert.match(clean.stdout, /安卓整库快照解析按文件棘轮 2 个文件共 1 处/);

  // 安全批量/分页接口在循环内不误报。
  put(kndroid, 'tools/mobile/engine/batch.ts', 'export function run(native: any, rows: any[]) {\n  for (const row of rows) {\n    native.scaleFsrs6RescheduleBatch(JSON.stringify([row]));\n  }\n}\n');
  assert.equal(run().status, 0, '批量/游标接口在循环内应放行');

  const actual = readFileSync(resolve('scripts/platform-guard-baseline.mjs'), 'utf8');
  assert.match(actual, /'rustTrainingCursor'/);
  assert.doesNotMatch(actual, /rustTrainingCursor:\s*\d/,'分页接口不得新增逐卡跨桥预算');

  // 新文件循环内逐卡读取：箭头回调与 ! 非空断言同样识别。
  put(kndroid, 'tools/mobile/engine/per-card.ts', 'export const load = (native: any, ids: string[]) => ids.map(id => JSON.parse(native.scaleCardGet!(id)));\n');
  const perCard = run();
  assert.notEqual(perCard.status, 0);
  assert.match(perCard.stderr, /循环内逐卡跨桥：kndroid\/tools\/mobile\/engine\/per-card\.ts:\d+ scaleCardGet/);

  // 循环内通过包装器逐卡写回同样拦截。
  put(kndroid, 'tools/mobile/engine/per-card.ts', 'export async function save(native: any, ids: string[]) {\n  for (const id of ids) await callNativeSyncAsync("scaleCardStateOp", id);\n}\n');
  const wrapper = run();
  assert.notEqual(wrapper.status, 0);
  assert.match(wrapper.stderr, /scaleCardStateOp/);

  // 已有文件新增逐卡跨桥超过基线拦截。
  put(kndroid, 'tools/mobile/engine/per-card.ts', 'export const ok = 1;\n');
  put(
    kndroid,
    'tools/mobile/engine/offline-engine-entry.ts',
    'export function run(native: any, ids: string[]) {\n' +
      '  for (const id of ids) {\n    native.scaleCardGet(id);\n    native.scaleCardGet(id);\n  }\n}\n',
  );
  const exceeded = run();
  assert.notEqual(exceeded.status, 0);
  assert.match(exceeded.stderr, /scaleCardGet 循环内调用 2 处 > 基线 1/);
});

test('平台架构守卫：平台分叉业务按文件与类别棘轮拦截，注释与界面文案不误报', t => {
  const { root, kndroid, put } = makeFixture(t, BASE_BASELINE);
  const run = () => spawnSync(process.execPath, [guard, root, kndroid], { encoding: 'utf8' });
  assert.equal(run().status, 0);

  // 新增平台文件出现排程/统计/排序/冲突/持久化规则签名必须拦截。
  put(root, 'mobile/new-business.ts', 'export function computeInterval() { return 1; }\n');
  const scheduling = run();
  assert.notEqual(scheduling.status, 0);
  assert.match(scheduling.stderr, /平台层分叉业务（排程规则）：kasaneri\/mobile\/new-business\.ts.*scheduling 标记 1 处 > 基线 0/);

  put(root, 'mobile/new-business.ts', 'export const sql = "SELECT id FROM nodes WHERE id = ?";\n');
  const sql = run();
  assert.notEqual(sql.status, 0);
  assert.match(sql.stderr, /平台层分叉业务（持久化规则）：kasaneri\/mobile\/new-business\.ts.*persistence 标记 1 处/);

  put(root, 'mobile/new-business.ts', 'export function interleave() { return 1; }\n');
  const ordering = run();
  assert.notEqual(ordering.status, 0);
  assert.match(ordering.stderr, /平台层分叉业务（排序规则）.*ordering 标记 1 处/);

  put(root, 'mobile/new-business.ts', '// computeInterval rankQueue SELECT id FROM nodes\nexport const label = "FSRS-6 排程展示";\n');
  assert.equal(run().status, 0, '注释与普通界面文案不应计入业务标记');

  // 已有文件超过基线计数拦截。
  put(
    root,
    'mobile/offline-engine-entry.ts',
    'const a = DefaultScheduler;\nconst b = DefaultScheduler;\nexport const ok = 1;\n',
  );
  const exceeded = run();
  assert.notEqual(exceeded.status, 0);
  assert.match(exceeded.stderr, /kasaneri\/mobile\/offline-engine-entry\.ts.*scheduling 标记 2 处 > 基线 1/);

  // 安卓 Kotlin 平台层同样受控，注释不计数。
  put(root, 'mobile/offline-engine-entry.ts', 'const a = DefaultScheduler;\nexport const ok = 1;\n');
  put(kndroid, 'app/src/main/java/com/incremental/reading/NewBusiness.kt', '// resolveConflict SELECT id FROM nodes\nfun computeStats() = 1\n');
  const kotlin = run();
  assert.notEqual(kotlin.status, 0);
  assert.match(kotlin.stderr, /平台层分叉业务（统计规则）：kndroid\/app\/src\/main\/java\/com\/incremental\/reading\/NewBusiness\.kt/);
});

test('平台架构守卫：安卓整库快照解析按文件棘轮，新文件或超限即失败', t => {
  const { root, kndroid, put } = makeFixture(t, BASE_BASELINE);
  const run = () => spawnSync(process.execPath, [guard, root, kndroid], { encoding: 'utf8' });
  assert.equal(run().status, 0);

  // 存量文件增加解析点超过该文件上限。
  put(
    kndroid,
    'app/src/main/java/com/incremental/reading/Foo.kt',
    'package com.incremental.reading\nfun load(raw: String) = JSONObject(raw) + JSONObject(raw)\n',
  );
  const exceeded = run();
  assert.notEqual(exceeded.status, 0);
  assert.match(exceeded.stderr, /安卓整库快照解析点增加：Foo\.kt 当前 2 处 > 文件棘轮上限 1/);

  // 新 Kotlin 文件出现快照解析点即拦截。
  put(kndroid, 'app/src/main/java/com/incremental/reading/Foo.kt', 'package com.incremental.reading\nfun load(raw: String) = JSONObject(raw)\n');
  put(kndroid, 'app/src/main/java/com/incremental/reading/sub/Bar.kt', 'package com.incremental.reading\nfun other(raw: String) = JSONObject(raw)\n');
  const added = run();
  assert.notEqual(added.status, 0);
  assert.match(added.stderr, /整库快照解析点增加：sub\/Bar\.kt 当前 1 处 > 文件棘轮上限 0/);

  // 过期基线条目必须清理。
  put(kndroid, 'app/src/main/java/com/incremental/reading/sub/Bar.kt', 'package com.incremental.reading\nfun other() = 1\n');
  put(
    root,
    'scripts/platform-guard-baseline.mjs',
    BASE_BASELINE.replace("export const SNAPSHOT_PARSE_BUDGET = { 'Foo.kt': 1 };", "export const SNAPSHOT_PARSE_BUDGET = { 'Foo.kt': 1, 'Gone.kt': 1 };"),
  );
  const stale = run();
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /安卓快照解析基线存在过期条目：Gone\.kt/);
});

test('平台架构守卫：安卓仓不存在时跳过安卓检查，不强制双仓共存', t => {
  const { root, kndroid } = makeFixture(t, BASE_BASELINE);
  rmSync(kndroid, { recursive: true, force: true });
  const res = spawnSync(process.execPath, [guard, root], {
    encoding: 'utf8',
    env: { ...process.env, KNDROID_DIR: join(root, 'missing-kndroid') },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /未发现安卓仓，已跳过安卓检查/);
  assert.match(res.stdout, /存量逐卡跨桥 0 处/);
});

test('安卓架构守卫：整库快照解析按文件棘轮正反例', t => {
  const source = resolve('..', 'kndroid', 'tools', 'check-android-architecture.mjs');
  if (!existsSync(source)) return;
  const root = mkdtempSync(join(tmpdir(), 'android-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ktDir = join(root, 'app/src/main/java/com/incremental/reading');
  mkdirSync(ktDir, { recursive: true });
  mkdirSync(join(root, 'tools'), { recursive: true });
  let script = readFileSync(source, 'utf8');
  script = script.replace(/export const LEGACY_LARGE_KT = \{[\s\S]*?\n\};/, 'export const LEGACY_LARGE_KT = {};');
  script = script.replace(/export const SNAPSHOT_PARSE_BUDGET = \{[\s\S]*?\n\};/, "export const SNAPSHOT_PARSE_BUDGET = { 'Foo.kt': 1 };");
  script = script.replace(/export const SHARED_PREFS_ALLOWLIST = new Set\(\[[\s\S]*?\n\]\);/, 'export const SHARED_PREFS_ALLOWLIST = new Set([]);');
  writeFileSync(join(root, 'tools/check-android-architecture.mjs'), script);
  writeFileSync(join(ktDir, 'Foo.kt'), 'fun load(raw: String) = JSONObject(raw)\n');
  const run = () => spawnSync(process.execPath, [join(root, 'tools/check-android-architecture.mjs')], { encoding: 'utf8' });
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /按文件棘轮 1 个文件共 1 处/);

  writeFileSync(join(ktDir, 'Foo.kt'), 'fun load(raw: String) = JSONObject(raw) + JSONObject(raw)\n');
  const exceeded = run();
  assert.notEqual(exceeded.status, 0);
  assert.match(exceeded.stderr, /整库快照解析点增加：Foo\.kt 当前 2 处 > 文件棘轮上限 1/);

  writeFileSync(join(ktDir, 'Foo.kt'), 'fun load(raw: String) = JSONObject(raw)\n');
  mkdirSync(join(ktDir, 'sub'));
  writeFileSync(join(ktDir, 'sub/Bar.kt'), 'fun other(raw: String) = JSONObject(raw)\n');
  const added = run();
  assert.notEqual(added.status, 0);
  assert.match(added.stderr, /整库快照解析点增加：sub\/Bar\.kt 当前 1 处 > 文件棘轮上限 0/);
});
