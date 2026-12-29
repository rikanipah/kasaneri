'use strict';

/**
 * 迁移收官专项核验：验证 Rust 核心接管后的 FSRS-6 算法与排程（关闭 Kasaneri 个性化扩展后）
 * 与 Anki 原生（fsrs-rs FSRS-6 + states/fuzz.rs + 学习步/毕业/按钮单调顺序规则）严格一致，
 * 同时显式核验 Kasaneri 个性化特性（负载均衡/轻松日/关联错峰/确定性种子/三层间隔隔离）不污染算法核心。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_SETTINGS,
  StudyService,
  constrainedFuzzBounds,
  fsrs6Float32ForgettingCurve,
  fsrs6Float32NextInterval,
  fsrs6Float32Step,
  getRustCore,
  normalizeSettings,
  openLibraryV48,
  stableRandom,
} = require('../dist/storage-test.cjs');

const FSRS6_DEFAULT = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483,
  0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

async function makeStudyEnv(t, initialNow, settingsPatch) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-anki-conf-'));
  let now = initialNow;
  const repo = (await openLibraryV48(path.join(root, 'library'), path.join(root, 'backup'), now)).repository;
  t.after(() => {
    repo.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const study = await StudyService.create(repo, () => now);
  const cfg = study.config();
  const stockAnkiSettings = normalizeSettings({
    ...DEFAULT_SETTINGS,
    ...cfg.settings,
    fsrsVersion: 'FSRS-6',
    fsrsWeights: FSRS6_DEFAULT,
    desiredRetention: 0.9,
    maximumInterval: 36500,
    enableShortTerm: true,
    learningSteps: ['1m', '10m'],
    relearningSteps: ['10m'],
    dayStartHour: 4,
    // 关闭 Kasaneri 个性化扩展以对照原生 Anki 行为
    loadBalance: false,
    reviewFuzz: false,
    learningStepFuzz: false,
    easyDays: [1, 1, 1, 1, 1, 1, 1],
    ...settingsPatch,
  });
  await study.saveConfig({ ...cfg, settings: stockAnkiSettings });
  return {
    repo,
    study,
    getNow: () => now,
    setNow: v => {
      now = v;
    },
  };
}

test('Anki Conformance 1: FSRS-6 Rust 核心公式、遗忘曲线反演、短期开闭与禁用 FSRS-7 校验', () => {
  const core = getRustCore();
  assert.ok(core, '必须由原生 Rust core-rs 执行');

  // 严禁 FSRS-7（34 维）进入
  assert.throws(() => core.fsrs6Step(Array(34).fill(0.1), null, 0, 3, true, null), /FSRS-6/);

  // 初始四档稳定性严格等于 w[0..3]，难度严格等于 clamp(w[4] - exp((r-1)*w[5]) + 1, 1, 10)
  for (let r = 1; r <= 4; r++) {
    const st = fsrs6Float32Step(FSRS6_DEFAULT, null, 0, r, true);
    assert.ok(Math.abs(st.stability - FSRS6_DEFAULT[r - 1]) < 1e-6);
    const expectedD = Math.min(10, Math.max(1, FSRS6_DEFAULT[4] - Math.exp((r - 1) * FSRS6_DEFAULT[5]) + 1));
    assert.ok(Math.abs(st.difficulty - expectedD) < 1e-5);
  }

  // 遗忘曲线性质：R(S, S) === 0.9，R(0, S) === 1.0，反演 R(nextInterval(S, Rd), S) === Rd
  for (const s of [0.5, 2.3065, 15.0, 120.0]) {
    assert.ok(Math.abs(fsrs6Float32ForgettingCurve(s, 0, FSRS6_DEFAULT[20]) - 1.0) < 1e-6);
    assert.ok(Math.abs(fsrs6Float32ForgettingCurve(s, s, FSRS6_DEFAULT[20]) - 0.9) < 1e-6);
    for (const rd of [0.75, 0.85, 0.9, 0.95]) {
      const ivl = fsrs6Float32NextInterval(s, rd, FSRS6_DEFAULT[20]);
      const rBack = fsrs6Float32ForgettingCurve(s, ivl, FSRS6_DEFAULT[20]);
      assert.ok(Math.abs(rBack - rd) < 1e-5, `s=${s}, rd=${rd}, rBack=${rBack}`);
    }
  }

  // 短期间隔开关对照：
  // s=0.5, rating=3 时 sinc = 0.5^(-w19)*exp(w17*w18) > 1，开启短期触发 sinc 增长；
  // s=2.3065, rating=3 时 sinc < 1，FSRS-6 强制 max(1, sinc) 保持不跌；rating=4 触发 sinc 大幅增长；
  // 关闭短期（enableShortTerm=false）时 elapsed=0 (R=1) 不触发短期 sinc 增长。
  const lowS = { stability: 0.5, difficulty: 6.0 };
  assert.ok(fsrs6Float32Step(FSRS6_DEFAULT, lowS, 0, 3, true).stability > lowS.stability);
  const midS = { stability: 2.3065, difficulty: 5.1 };
  assert.ok(Math.abs(fsrs6Float32Step(FSRS6_DEFAULT, midS, 0, 3, true).stability - midS.stability) < 1e-5);
  assert.ok(fsrs6Float32Step(FSRS6_DEFAULT, midS, 0, 4, true).stability > midS.stability * 1.5);
  assert.ok(Math.abs(fsrs6Float32Step(FSRS6_DEFAULT, lowS, 0, 3, false).stability - lowS.stability) < 1e-5);

  // Anki states/fuzz.rs 分段抖动公式核对
  assert.equal(core.fuzzDelta(2.4), 0);
  assert.ok(Math.abs(core.fuzzDelta(7) - (1 + 0.15 * 4.5)) < 1e-12);
  assert.ok(Math.abs(core.fuzzDelta(20) - (1 + 0.15 * 4.5 + 0.1 * 13)) < 1e-12);
  assert.ok(Math.abs(core.fuzzDelta(50) - (1 + 0.15 * 4.5 + 0.1 * 13 + 0.05 * 30)) < 1e-12);
  const [lo, hi] = constrainedFuzzBounds(10, 1, 36500);
  assert.ok(lo < 10 && hi > 10);
});

test('Anki Conformance 2: 排程状态机（新卡初学步、Hard 均值、毕业、Review 按钮严格单调、重学）与 Anki 一致', async t => {
  const t0 = new Date('2026-12-25T10:00:00+08:00').getTime();
  const env = await makeStudyEnv(t, t0, {});
  const folder = env.repo.create({ parentId: null, kind: 'folder', title: 'Anki校验' }).node;
  await env.study.hierarchyChanged();
  const card = env.repo.create({
    parentId: folder.id,
    kind: 'cloze',
    title: '新卡1',
    content: '问题',
    answer: '答案',
  }).node;
  env.study.register(card.id);
  env.study.setEnabled(card.id, true);

  // 1. 新卡首评 4 档预览（learningSteps=['1m','10m']）：
  //    Again=1m(step 0), Hard=floor((1m+10m)/2)=5.5m(step 0), Good=10m(step 1), Easy=直接毕业(Review)
  const sNew = env.study.start(null, 'cards');
  const pNew = Object.fromEntries(sNew.item.preview.map(e => [e.rating, e]));
  assert.equal(pNew[1].dueAt - t0, 60_000, 'New Again 应为第 1 步 1m');
  assert.equal(pNew[2].dueAt - t0, 330_000, 'New Hard (2步) 应为 (1m+10m)/2 = 5.5m');
  assert.equal(pNew[3].dueAt - t0, 600_000, 'New Good 应进入第 2 步 10m');
  assert.ok(pNew[4].days >= 1, 'New Easy 应直接毕业为复习卡');

  // 推进到第 2 步（Good -> step 1）
  env.study.grade({ sessionId: sNew.sessionId, token: sNew.item.token, revision: sNew.item.revision, rating: 3 });
  const t2 = t0 + 600_000;
  env.setNow(t2);
  const sStep1 = env.study.start(null, 'cards');
  const pStep1 = Object.fromEntries(sStep1.item.preview.map(e => [e.rating, e]));
  assert.equal(pStep1[1].dueAt - t2, 60_000, 'Learning step 1 Again 回退第 1 步 1m');
  assert.equal(pStep1[2].dueAt - t2, 600_000, 'Learning step 1 Hard 重复当前步 10m');
  assert.ok(pStep1[3].days >= 1, 'Learning 最后一步 Good 毕业');
  assert.ok(pStep1[4].days >= pStep1[3].days + 1, '毕业时 Easy 严格大于 Good');

  // 毕业进入 Review 阶段
  env.study.grade({ sessionId: sStep1.sessionId, token: sStep1.item.token, revision: sStep1.item.revision, rating: 3 });
  const gradRow = env.repo
    .query('SELECT stage, due_at, stability, difficulty FROM review_cards WHERE node_id=?')
    .get(card.id);
  assert.equal(gradRow.stage, 2, '毕业后必须为 Review (stage=2)');

  // 2. Review 卡片按钮严格单调约束：Again 进入重学(stage=3)，Hard < Good < Easy
  const tReview = Number(gradRow.due_at) + 3_600_000;
  env.setNow(tReview);
  const sRev = env.study.start(null, 'cards');
  const pRev = Object.fromEntries(sRev.item.preview.map(e => [e.rating, e]));
  assert.equal(pRev[1].dueAt - tReview, 600_000, 'Review Again 进入 relearningSteps[0]=10m');
  assert.ok(
    pRev[2].days < pRev[3].days && pRev[3].days < pRev[4].days,
    `Review 按钮必须满足 Hard(${pRev[2].days}) < Good(${pRev[3].days}) < Easy(${pRev[4].days})`,
  );

  // 3. Review 遗忘（Again）后 lapses+1、stage=3，再按 Good 重学毕业回 stage=2
  env.study.grade({ sessionId: sRev.sessionId, token: sRev.item.token, revision: sRev.item.revision, rating: 1 });
  const lapseRow = env.repo.query('SELECT stage, lapses FROM review_cards WHERE node_id=?').get(card.id);
  assert.equal(lapseRow.stage, 3, 'Review Again 后进入 Relearning (stage=3)');
  assert.equal(lapseRow.lapses, 1, '遗忘次数 lapses 必须 +1');
  env.setNow(tReview + 600_000);
  const sRelearn = env.study.start(null, 'cards');
  env.study.grade({
    sessionId: sRelearn.sessionId,
    token: sRelearn.item.token,
    revision: sRelearn.item.revision,
    rating: 3,
  });
  const regradRow = env.repo.query('SELECT stage FROM review_cards WHERE node_id=?').get(card.id);
  assert.equal(regradRow.stage, 2, 'Relearning 完成最后一步后毕业回 Review (stage=2)');
});

test('Anki Conformance 3: 单步 learningSteps Hard 1.5x、关闭短期直毕、与 Kasaneri 三层间隔个性化隔离校验', async t => {
  const t0 = new Date('2026-12-25T10:00:00+08:00').getTime();

  // 单步 learningSteps=['10m'] 时 Hard = min(10m * 1.5, 10m + 1d) = 15m（Anki 原生规则）
  const envSingle = await makeStudyEnv(t, t0, { learningSteps: ['10m'] });
  const folder = envSingle.repo.create({ parentId: null, kind: 'folder', title: '单步' }).node;
  await envSingle.study.hierarchyChanged();
  const c1 = envSingle.repo.create({ parentId: folder.id, kind: 'cloze', title: '单步卡', content: 'Q', answer: 'A' }).node;
  envSingle.study.register(c1.id);
  envSingle.study.setEnabled(c1.id, true);
  const sSingle = envSingle.study.start(null, 'cards');
  const pSingle = Object.fromEntries(sSingle.item.preview.map(e => [e.rating, e]));
  assert.equal(pSingle[2].dueAt - t0, 900_000, '单步 10m 下 Hard 应为 15m');

  // 关闭短期（enableShortTerm=false）：新卡 Good 直接毕业进入 Review，稳定性严格等于 w[2]
  const envNoShort = await makeStudyEnv(t, t0, { enableShortTerm: false, learningSteps: ['1m', '10m'] });
  const f2 = envNoShort.repo.create({ parentId: null, kind: 'folder', title: '无短期' }).node;
  await envNoShort.study.hierarchyChanged();
  const c2 = envNoShort.repo.create({ parentId: f2.id, kind: 'cloze', title: '无短期卡', content: 'Q', answer: 'A' }).node;
  envNoShort.study.register(c2.id);
  envNoShort.study.setEnabled(c2.id, true);
  const sNoShort = envNoShort.study.start(null, 'cards');
  envNoShort.study.grade({
    sessionId: sNoShort.sessionId,
    token: sNoShort.item.token,
    revision: sNoShort.item.revision,
    rating: 3,
  });
  const noShortRow = envNoShort.repo.query('SELECT stage, stability FROM review_cards WHERE node_id=?').get(c2.id);
  assert.equal(noShortRow.stage, 2, '关闭短期后新卡 Good 直接进入 Review');
  assert.ok(Math.abs(noShortRow.stability - FSRS6_DEFAULT[2]) < 1e-4, '无短期新卡稳定性严格等于 w[2]');

  // Kasaneri 个性化扩展（loadBalance=true + reviewFuzz=true + easyDays）仅偏移实际到期日，不污染算法稳定性与难度
  const envCustom = await makeStudyEnv(t, t0, {
    enableShortTerm: false,
    loadBalance: true,
    reviewFuzz: true,
    easyDays: [0.5, 1, 1, 1, 1, 1, 0.5],
  });
  const f3 = envCustom.repo.create({ parentId: null, kind: 'folder', title: '个性化' }).node;
  await envCustom.study.hierarchyChanged();
  const c3 = envCustom.repo.create({ parentId: f3.id, kind: 'cloze', title: '个性化卡', content: 'Q', answer: 'A' }).node;
  envCustom.study.register(c3.id);
  envCustom.study.setEnabled(c3.id, true);
  const sCustom = envCustom.study.start(null, 'cards');
  envCustom.study.grade({
    sessionId: sCustom.sessionId,
    token: sCustom.item.token,
    revision: sCustom.item.revision,
    rating: 4,
  });
  const customRow = envCustom.repo
    .query('SELECT stability, difficulty, state FROM review_cards WHERE node_id=?')
    .get(c3.id);
  const parsedState = JSON.parse(customRow.state);
  assert.ok(Math.abs(customRow.stability - FSRS6_DEFAULT[3]) < 1e-4, '个性化负载均衡不得篡改 FSRS-6 算法稳定性');
  assert.ok(Number.isFinite(parsedState.algorithmIntervalDays), '三层间隔保留纯净算法间隔 algorithmIntervalDays');
  assert.ok(Number.isFinite(parsedState.finalIntervalDays), '三层间隔独立记录实际排程间隔 finalIntervalDays');
  assert.equal(stableRandom('seed-A'), stableRandom('seed-A'), 'Kasaneri 确定性随机种子跨次/跨端稳定');
});
