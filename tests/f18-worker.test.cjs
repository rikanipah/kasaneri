"use strict";
const { test } = require("node:test"), assert = require("node:assert/strict"), path = require("node:path"), fs = require("node:fs"), crypto = require("node:crypto");
const { Worker } = require("node:worker_threads"), { DatabaseSync } = require("node:sqlite");
const root = path.resolve(__dirname, ".."), worker = path.join(root, "dist/worker.cjs");
const { DatabaseClient, Repository, StudyService } = require(path.join(root, "dist/storage-test.cjs"));
const hash = (b) => crypto.createHash("sha256").update(b).digest("hex");
const DAY = 864e5;
async function fixture(t, mode) {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "f06-worker-draft-")), libraryDir = path.join(dir, "lib"), trashDir = path.join(dir, "trash");
  let db = new Repository(libraryDir, trashDir), client;
  t.after(async () => {
    db?.close();
    await client?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const s = await StudyService.create(db), cfg = s.config();
  await s.saveConfig({ settings: { ...cfg.settings, fsrsVersion: "FSRS-6", fsrsWeights: [], ignoreRevlogsBefore: "2025-01-01", loadBalance: true, rescheduleOnChange: true, dayStartHour: 4 }, shortcuts: cfg.shortcuts });
  const deck = (name, parent2) => db.zones.createContainer("review", name, parent2);
  const parent = deck("Parent"), child = deck("Child", parent), peer = deck("Peer"), leaf = deck("Inherited", mode === "interrupted" ? null : parent);
  const decks = [parent, child, peer, leaf], parentId = db.ensureDefaultFolder(), mature = [], base = new Date(2024, 4, 1, 12).getTime();
  await s.hierarchyChanged();
  await s.saveDeckConfig({ folderId: child, overrides: { desiredRetention: 0.91 } });
  const insert = db.query("INSERT INTO hist.review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,'ts-fsrs/6.0.0:FSRS-6',?,?,'{}')");
  const card = (title, deckId) => {
    const id = db.create({ kind: "cloze", parentId, title, content: "Q", answer: "A" }).node.id;
    s.register(id);
    s.setEnabled(id, true);
    db.zones.moveCards("review", [id], deckId);
    return id;
  };
  db.transaction(() => {
    // 同级组使用不同的评价分布，确保上级组在全局组保存后仍有独立候选。
    for (let i = 0; i < 30; i++) {
      const id = card("Train" + i, decks[Math.floor(i / 10)]);
      for (let j = 0; j < 10; j++) insert.run("train-" + i + "-" + j, id, Date.UTC(2025, 0, 2 + j * j, 12, i), j ? (i >= 20 ? 4 : 1 + (i + j) % 4) : 3, JSON.stringify({ state: j ? 2 : 1 }), "{}");
    }
    // 排程样本早于训练截止日，不干扰候选训练。
    for (const [i, deckId] of decks.entries()) {
      const id = card("Mature" + i, deckId);
      mature.push(id);
      const old = JSON.parse(db.query("SELECT state FROM review_cards WHERE node_id=?").get(id).state);
      const due = Date.now() + 365 * DAY;
      const current = { ...old, reps: 2, difficulty: 5, stability: 10 + i * 3, state: 2, dueAt: new Date(due), lastReviewAt: new Date(base) };
      const prior = { ...current, reps: 1, lastReviewAt: new Date(base - DAY) };
      db.query("UPDATE review_cards SET stage=2,due_at=?,state=? WHERE node_id=?").run(due, JSON.stringify(current), id);
      insert.run("prev-" + i, id, base - DAY, 3, '{"reps":0,"state":0}', JSON.stringify(prior));
      insert.run("last-" + i, id, base, 3, JSON.stringify(prior), JSON.stringify(current));
    }
  });
  if (mode === "parentfault") db.query("CREATE TRIGGER abort_draft AFTER UPDATE ON settings WHEN NEW.key='optimizationDraftV1' AND EXISTS(SELECT 1 FROM deck_settings WHERE folder_id='" + parent + "') BEGIN SELECT RAISE(ABORT,'audit-parent'); END").run();
  if (mode === "fault") db.query("CREATE TRIGGER abort_draft AFTER UPDATE ON settings WHEN NEW.key='optimizationDraftV1' AND (SELECT json_array_length(json_extract(value,'$.fsrsWeights')) FROM settings WHERE key='studySettings')>0 BEGIN SELECT RAISE(ABORT,'audit-progress'); END").run();
  db.close();
  db = null;
  const sql = (file, fn, write = false) => {
    const r = new DatabaseSync(path.join(libraryDir, file + ".sqlite"), { readOnly: !write });
    try {
      return fn(r);
    } finally {
      r.close();
    }
  };
  const lib = (fn, w) => sql("library", fn, w);
  const plan = () => lib((r) => JSON.parse(r.prepare("SELECT value FROM settings WHERE key='optimizationPlanV1'").get()?.value ?? "null"));
  const progress = () => lib((r) => r.prepare("SELECT value FROM settings WHERE key='optimizationDraftV1'").get()?.value);
  const cards = () => lib((r) => r.prepare("SELECT node_id AS id,due_at AS due,state FROM review_cards WHERE stage=2 ORDER BY node_id").all());
  const active = () => [
    lib((r) => ["SELECT key,value FROM settings WHERE key IN ('studySettings','shortcuts','optimizationBatchV1') ORDER BY key", "SELECT * FROM deck_settings ORDER BY folder_id", "SELECT * FROM review_cards ORDER BY node_id", "SELECT * FROM sync_op_stream ORDER BY seq"].map((q) => hash(JSON.stringify(r.prepare(q).all())))),
    sql("history", (r) => ["review_log", "study_operations"].map((table) => hash(JSON.stringify(r.prepare("SELECT * FROM " + table + " ORDER BY rowid").all()))))
  ];
  async function open() {
    if (client) await client.close();
    client = new DatabaseClient(new Worker(worker, { workerData: { libraryDir, trashDir, locale: "en" } }), () => {
    });
    await client.ready;
  }
  const req = (k, v) => client.request(k, v), call = (action, state) => req("optimizeBatchDraft", action === "status" ? { action } : { action, token: state.token });
  const effective = async () => [await req("configGet"), ...await Promise.all(decks.map((folderId) => req("deckConfig", { folderId })))];
  await open();
  const initial = active(), before = cards(), origCfg = await effective();
  const unchanged = async () => {
    assert.deepEqual(active(), initial);
    assert.deepEqual(await effective(), origCfg);
  };
  const idle = await call("status");
  assert.equal(idle.phase, "idle");
  assert.equal(idle.enabled, true);
  let train = await call("start", idle);
  assert.equal(train.total, 4);
  if (mode === 'resume') {
    const core = require(path.join(root, 'dist/storage-test.cjs')).getRustCore();
    const id = crypto.randomUUID(), flag = new Int32Array(new SharedArrayBuffer(4));
    const previous = progress();
    assert.equal(core.fsrs6BeginTask(id), true);
    try {
      Atomics.store(flag, 0, 1);
      assert.equal(core.fsrs6CancelTask(id), true);
      const stopped = await req('optimizeBatchDraft', { action:'step', token:train.token, trainingControl:{id,flag} });
      assert.equal(stopped.token, train.token);
      assert.equal(stopped.results.length, 0);
      assert.equal(progress(), previous);
      await unchanged();
    } finally { assert.equal(core.fsrs6EndTask(id), true); }
  }
  for (let i = 0; i < 4; i++) {
    const next = await call("step", train);
    assert.equal(next.results.length, i + 1);
    assert.equal(next.saved, void 0);
    await unchanged();
    if (i === 0) {
      await open();
      train = await call("resume", next);
      assert.deepEqual(train.results, next.results);
    } else train = next;
  }
  assert.equal(train.phase, "ready");
  assert.equal(train.results[0].status, "staged");
  assert.equal(train.results[1].status, "staged");
  const staged = JSON.parse(progress()).items.map((x) => x.prior.candidate);
  let preview = await call("preview", train);
  assert.equal(preview.phase, "preview");
  assert.ok(preview.summary);
  await unchanged();
  const approved = plan();
  assert.deepEqual(approved.summary, preview.summary);
  assert.deepEqual(approved.changes.map((x) => x.id).sort(), [...mature].sort());
  const owners = new Map(approved.owners.map((x) => [x.deckId, x.folderId]));
  for (let j = 0; j < 4; j++) {
    const nearest = [j === 3 ? null : staged[j + 1] ? decks[j] : null, ...(j === 1 || (j === 3 && mode !== "interrupted")) && staged[1] ? [parent] : []].find(Boolean) ?? null;
    assert.equal(owners.get(decks[j]), nearest);
  }
  // 每一步只可修改本次批准归属的卡片，逐行比对完整状态及到期日。
  const verifyStep = (completed) => {
    const saved = new Set(train.results.slice(0, completed).map((x) => x.folderId));
    for (const row of cards()) {
      const change = approved.changes.find((x) => x.id === row.id);
      const expected = saved.has(owners.get(change.deckId)) ? change : before.find((x) => x.id === row.id);
      assert.equal(row.due, expected.due);
      assert.equal(row.state, expected.state);
    }
  };
  assert.equal(preview.summary.total.participating, 4);
  assert.equal(preview.summary.total.earlier, 4);
  assert.equal(preview.summary.total.newlyDue, 4);
  await assert.rejects(call("confirm", train));
  await unchanged();
  if (mode === "cancel") {
    const discarded = await call("discard", preview);
    assert.equal(discarded.phase, "idle");
    assert.equal(plan(), null);
    await assert.rejects(call("confirm", preview));
    await open();
    assert.equal((await call("status")).phase, "idle");
    await unchanged();
    return;
  }
  if (mode === "stale") {
    sql("history", (r) => assert.equal(r.prepare("UPDATE review_log SET rating=4 WHERE event_id='train-0-1' AND rating=2").run().changes, 1), true);
    const current = active();
    await assert.rejects(call("confirm", preview));
    assert.deepEqual(active(), current);
    return;
  }
  if (mode === "resume") {
    const summary = preview.summary;
    await open();
    const persisted = await call("status");
    const resumed = await call("resume", persisted);
    assert.equal(resumed.phase, "ready");
    await assert.rejects(call("confirm", preview));
    preview = await call("preview", resumed);
    assert.deepEqual(preview.summary, summary);
    assert.deepEqual(plan(), approved);
    await unchanged();
  }
  let saving = await call("confirm", preview);
  assert.equal(saving.phase, "saving");
  assert.equal(saving.completed, 0);
  await unchanged();
  await assert.rejects(call("confirm", preview));
  await assert.rejects(call("discard", saving));
  await unchanged();
  if (mode === "tampered") {
    lib((r) => r.prepare("UPDATE settings SET value=json_set(value,'$.changes[0].due',0) WHERE key='optimizationPlanV1'").run(), true);
    await assert.rejects(call("step", saving));
    await unchanged();
    return;
  }
  if (mode === "fault") {
    const prior = progress();
    await assert.rejects(call("step", saving), /audit-progress/);
    assert.equal(progress(), prior);
    await unchanged();
    lib((r) => r.exec("DROP TRIGGER abort_draft"), true);
    await open();
    saving = await call("resume", await call("status"));
    assert.equal(saving.completed, 0);
    await unchanged();
  }
  for (let i = 0; i < 4; i++) {
    if (i === 1 && mode === "parentfault") {
      const prior = progress(), cfg2 = await effective(), snap = active();
      await assert.rejects(call("step", saving), /audit-parent/);
      assert.equal(progress(), prior);
      assert.deepEqual(active(), snap);
      assert.deepEqual(await effective(), cfg2);
      lib((r) => r.exec("DROP TRIGGER abort_draft"), true);
      await open();
      saving = await call("resume", await call("status"));
      assert.equal(saving.completed, 1);
    }
    if (i === 1 && mode === "restart") {
      const snap = active(), applied = await effective();
      const reset = await call("restart", saving);
      assert.equal(reset.phase, "idle");
      assert.equal(plan(), null);
      await assert.rejects(call("step", saving));
      await open();
      assert.deepEqual(active(), snap);
      assert.deepEqual(await effective(), applied);
      const again = await call("start", reset);
      assert.equal(again.results.length, 0);
      const trained = await call("step", again);
      assert.equal(trained.results[0].folderId, null);
      assert.deepEqual(active(), snap);
      return;
    }
    if (i === 1 && mode === "interrupted") {
      const applied = await effective();
      lib((r) => r.prepare("UPDATE review_cards SET due_at=due_at+5000 WHERE node_id=?").run(mature[1]), true);
      const snap = active();
      await assert.rejects(call("step", saving));
      assert.deepEqual(active(), snap);
      const resume = await call("resume", saving);
      assert.equal(resume.phase, "ready");
      assert.equal(plan(), null);
      assert.deepEqual(active(), snap);
      assert.deepEqual(await effective(), applied);
      const again = await call("preview", resume);
      const remaining = plan();
      assert.equal(again.phase, "preview");
      // 独立继承全局的卡已保存。其余卡按批准时的实际归属检查，不假设某个小牌组必定跳过。
      assert.equal(owners.get(leaf), null);
      const pending = approved.changes.filter(x => owners.get(x.deckId) !== null);
      assert.deepEqual(remaining.changes.map(x => x.id).sort(), pending.map(x => x.id).sort());
      const token = await call("confirm", again);
      let next = token;
      for (let j = 0; j < 4; j++) {
        next = await call("step", next);
        if (!j) assert.equal(next.saved, void 0);
      }
      assert.equal(next.phase, "done");
      for (const ch of remaining.changes) {
        const row = cards().find((x) => x.id === ch.id);
        assert.equal(row.state, ch.state);
        assert.equal(row.due, ch.due);
      }
      return;
    }
    verifyStep(i);
    const old = saving;
    saving = await call("step", old);
    assert.equal(saving.completed, i + 1);
    assert.equal(saving.phase, i === 3 ? "done" : "saving");
    if (staged[i]) {
      assert.equal(saving.results[i].status, "applied");
      assert.equal(saving.saved, i ? "deckConfigSave" : "configSave");
    }
    await assert.rejects(call("step", old));
    if (i === 0 || i === 2) {
      const after2 = active();
      await open();
      const state = await call("status");
      assert.equal(state.completed, i + 1);
      saving = await call("resume", state);
      assert.equal(saving.phase, "saving");
      assert.equal(saving.completed, i + 1);
      assert.deepEqual(active(), after2);
      await assert.rejects(call("discard", saving));
    }
  }
  verifyStep(4);
  assert.equal(plan(), null);
  const result = await effective();
  assert.equal(result[2].effective.desiredRetention, 0.91);
  for (let i = 0; i < 4; i++) if (staged[i]) assert.deepEqual(i ? result[i].effective.fsrsWeights : result[0].settings.fsrsWeights, staged[i].fsrsWeights);
  assert.deepEqual(result[4].effective.fsrsWeights, result[1].effective.fsrsWeights);
  const after = cards();
  assert.equal(after.length, 4);
  for (const [i, row] of after.entries()) {
    assert.equal(row.id, before[i].id);
    assert.ok(row.due < before[i].due);
    assert.ok(row.due < Date.now());
    const v = JSON.parse(row.state);
    assert.equal(v.stability, JSON.parse(before[i].state).stability);
    assert.equal(Date.parse(v.dueAt), row.due);
  }
  await open();
  assert.equal((await call("status")).phase, "done");
  await assert.rejects(call("step", saving));
  assert.deepEqual(cards(), after);
}
const scenarios = {
  cancel: "取消预览不改变配置、同步流水、历史和排程",
  resume: "训练、预览及保存分别跨 Worker 重启，批准结果逐卡一致",
  fault: "全局组断点写入失败，回滚后可重试",
  stale: "预览后同刻替换一条评价，旧确认失效",
  parentfault: "上级组断点写入失败，保留已提交的全局结果",
  restart: "放弃保存进度只删除断点，重跑保留已提交权重和日期",
  interrupted: "保存中外部改期，旧计划停止并重新预览未提交组",
  tampered: "确认后持久化排程被改动，拒绝执行"
};
for (const [mode, title] of Object.entries(scenarios)) test("F06 整批优化 " + title, { timeout: 6e4 }, async (t) => fixture(t, mode));
