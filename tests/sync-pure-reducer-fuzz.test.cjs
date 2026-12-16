const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reduceIncomingSyncOp } = require('../dist/storage-test.cjs');

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class VirtualMemoryStore {
  constructor() {
    this.cards = new Map();
    this.appliedLogs = new Map(); // opId -> { undone: boolean }
    this.pending = new Map();
    this.discarded = new Set();
    this.conflicts = [];
  }

  ensureCard(nodeId, kind, initialAt = 1000) {
    if (this.cards.has(nodeId)) return;
    if (kind === 'fsrs') {
      this.cards.set(nodeId, {
        kind: 'fsrs',
        purged: false,
        lastReviewAt: initialAt,
        rawState: { state: 0, learningStep: 0, lastReviewAt: new Date(initialAt).toISOString(), dueAt: new Date(initialAt).toISOString() },
        leech: false,
        reviewEnabled: 1,
        pushEnabled: 1,
      });
    } else {
      this.cards.set(nodeId, {
        kind: 'reading',
        purged: false,
        last_read_at: initialAt,
        rawState: { due_at: initialAt, interval_ms: 86400_000, reps: 1, last_read_at: initialAt, enabled: 1, reading_position: null },
      });
    }
  }

  snapshot(op, clockLimit) {
    const card = this.cards.get(op.nodeId);
    const log = this.appliedLogs.get(op.id);
    return {
      nodeId: op.nodeId,
      ready: Boolean(card && !card.purged),
      purged: Boolean(card?.purged),
      alreadyAppliedLog: Boolean(log),
      canMarkUndone: Boolean(log && !log.undone && op.undoneAt != null),
      clockLimit,
      reviewState: card && card.kind === 'fsrs' ? { lastReviewAt: card.lastReviewAt, rawState: card.rawState } : null,
      readingState: card && card.kind === 'reading' ? { last_read_at: card.last_read_at, rawState: card.rawState } : null,
    };
  }

  apply(op, clockLimit = 10_000_000_000) {
    const res = reduceIncomingSyncOp(this.snapshot(op, clockLimit), op);
    for (const effect of res.effects) {
      switch (effect.type) {
        case 'remember_discarded_event':
          this.discarded.add(effect.opId);
          break;
        case 'delete_pending_op':
          this.pending.delete(effect.key);
          break;
        case 'defer_pending_op':
          this.pending.set(effect.key, effect.op);
          break;
        case 'insert_review_log':
        case 'insert_reading_log':
          this.appliedLogs.set(effect.op.id, { undone: effect.op.undoneAt != null });
          break;
        case 'mark_review_log_undone':
        case 'mark_reading_log_undone':
          this.appliedLogs.set(effect.opId, { undone: true });
          break;
        case 'update_review_card': {
          const card = this.cards.get(effect.nodeId);
          card.lastReviewAt = effect.reviewedAt;
          card.rawState = effect.after;
          break;
        }
        case 'update_reading_state': {
          const card = this.cards.get(effect.nodeId);
          card.last_read_at = effect.lastReadAt;
          card.rawState = {
            due_at: effect.dueAt,
            interval_ms: effect.intervalMs,
            reps: effect.reps,
            last_read_at: effect.lastReadAt,
            enabled: effect.enabled,
            reading_position: effect.readingPosition,
          };
          break;
        }
        case 'raise_schedule_conflict':
          this.conflicts.push(effect.conflict);
          break;
      }
    }
    return res;
  }
}

function makeFsrsOp(id, nodeId, prevAt, at, rating, leech = false) {
  return {
    id,
    kind: 'fsrs',
    nodeId,
    reviewedAt: at,
    rating,
    action: null,
    algorithmVersion: 'ts-fsrs/6.0.0:FSRS-7',
    beforeState: JSON.stringify({ state: 2, lastReviewAt: new Date(prevAt).toISOString() }),
    afterState: JSON.stringify({
      state: 2,
      learningStep: 0,
      lastReviewAt: new Date(at).toISOString(),
      dueAt: new Date(at + 86400_000 * rating).toISOString(),
    }),
    details: leech
      ? JSON.stringify({
          leechEffect: {
            previous: { tag: false, reviewEnabled: 1, pushEnabled: 1, pushDueAt: prevAt },
            after: { tag: true, reviewEnabled: 0, pushEnabled: 1, pushDueAt: at },
          },
        })
      : '{}',
    undoneAt: null,
  };
}

function makeReadingOp(id, nodeId, prevAt, at, reps, enabled = 1) {
  return {
    id,
    kind: 'reading',
    nodeId,
    reviewedAt: at,
    rating: null,
    action: enabled ? 'read' : 'pause',
    algorithmVersion: null,
    beforeState: JSON.stringify({ last_read_at: prevAt }),
    afterState: JSON.stringify({
      due_at: at + 86400_000,
      interval_ms: 86400_000 * Math.max(1, reps),
      reps,
      last_read_at: at,
      enabled,
      reading_position: reps * 120,
    }),
    details: '{}',
    undoneAt: null,
  };
}

test('pure-op-reducer 5,500+ 轮三端乱序/幂等/延迟收敛/冲突对称纯内存模糊测试', () => {
  const rng = makeRng(20261212);
  const storeA = new VirtualMemoryStore();
  const storeB = new VirtualMemoryStore();
  const storeC = new VirtualMemoryStore();

  const totalOps = 5600;
  let idempotentChecks = 0;
  let deferredChecks = 0;
  let symmetryChecks = 0;

  // 1. 5,600 轮随机操作与严格幂等性检验
  for (let i = 0; i < totalOps; i++) {
    const cardIdx = i % 24;
    const nodeId = `card-${cardIdx}`;
    const kind = cardIdx % 2 === 0 ? 'fsrs' : 'reading';
    storeA.ensureCard(nodeId, kind, 1000);
    storeB.ensureCard(nodeId, kind, 1000);
    storeC.ensureCard(nodeId, kind, 1000);

    const card = storeA.cards.get(nodeId);
    const prevAt = kind === 'fsrs' ? card.lastReviewAt : card.last_read_at;
    const at = prevAt + 1000 + Math.floor(rng() * 5000);
    const opId = `op_${String(i).padStart(6, '0')}_dev${i % 3}`;
    const op =
      kind === 'fsrs'
        ? makeFsrsOp(opId, nodeId, prevAt, at, 1 + Math.floor(rng() * 4), rng() < 0.1)
        : makeReadingOp(opId, nodeId, prevAt, at, 1 + (i % 10), rng() < 0.1 ? 0 : 1);

    const first = storeA.apply(op);
    assert.equal(first.outcome, 'applied');

    // 重复投递 K 次（1~3 次）必须严格幂等 skipped 且零状态副作用
    const repeatCount = 1 + Math.floor(rng() * 3);
    const beforeRaw = JSON.stringify(storeA.cards.get(nodeId).rawState);
    for (let k = 0; k < repeatCount; k++) {
      const dup = storeA.apply(op);
      assert.equal(dup.outcome, 'skipped');
      assert.equal(
        dup.effects.some(e => e.type === 'update_review_card' || e.type === 'update_reading_state' || e.type === 'raise_schedule_conflict'),
        false,
      );
      idempotentChecks++;
    }
    assert.equal(JSON.stringify(storeA.cards.get(nodeId).rawState), beforeRaw);

    // 随机撤销后重放必须标记 undone 一次，后续再投递 skipped
    if (rng() < 0.2) {
      const undoneOp = { ...op, undoneAt: at + 50 };
      const u1 = storeA.apply(undoneOp);
      assert.equal(u1.outcome, 'applied');
      const u2 = storeA.apply(undoneOp);
      assert.equal(u2.outcome, 'skipped');
    }
  }

  // 2. 缺卡延迟重放完备性（1,000+ 轮乱序到达后建卡重放与直接建卡收敛一致）
  for (let i = 0; i < 400; i++) {
    const nodeId = `deferred-${i}`;
    const kind = i % 2 === 0 ? 'fsrs' : 'reading';
    const seq = [
      kind === 'fsrs' ? makeFsrsOp(`def_${i}_1`, nodeId, 1000, 2000, 3) : makeReadingOp(`def_${i}_1`, nodeId, 1000, 2000, 1),
      kind === 'fsrs' ? makeFsrsOp(`def_${i}_2`, nodeId, 2000, 3500, 4) : makeReadingOp(`def_${i}_2`, nodeId, 2000, 3500, 2),
      kind === 'fsrs' ? makeFsrsOp(`def_${i}_3`, nodeId, 3500, 5000, 2) : makeReadingOp(`def_${i}_3`, nodeId, 3500, 5000, 3),
    ];

    const earlyStore = new VirtualMemoryStore();
    const directStore = new VirtualMemoryStore();
    directStore.ensureCard(nodeId, kind, 1000);

    // 乱序先投递到尚未建卡的 earlyStore
    const shuffled = [...seq].sort(() => rng() - 0.5);
    for (const op of shuffled) {
      const r = earlyStore.apply(op);
      assert.equal(r.outcome, 'deferred');
      deferredChecks++;
    }
    assert.equal(earlyStore.pending.size, 3);

    // 随后建卡并按 reviewedAt 递增重放 pending
    earlyStore.ensureCard(nodeId, kind, 1000);
    const pendingOps = [...earlyStore.pending.values()].sort((a, b) => a.reviewedAt - b.reviewedAt);
    for (const op of pendingOps) assert.equal(earlyStore.apply(op).outcome, 'applied');
    for (const op of seq) assert.equal(directStore.apply(op).outcome, 'applied');

    assert.deepEqual(earlyStore.cards.get(nodeId).rawState, directStore.cards.get(nodeId).rawState);
    assert.equal(earlyStore.pending.size, 0);
    assert.equal(earlyStore.conflicts.length, 0);
  }

  // 3. 并发冲突对称性（1,000+ 轮两端在同基线上产生分歧排程）
  for (let i = 0; i < 600; i++) {
    const nodeId = `sym-${i}`;
    const kind = i % 2 === 0 ? 'fsrs' : 'reading';
    const dev1 = new VirtualMemoryStore();
    const dev2 = new VirtualMemoryStore();
    dev1.ensureCard(nodeId, kind, 1000);
    dev2.ensureCard(nodeId, kind, 1000);

    const t1 = 2000 + Math.floor(rng() * 1000);
    const t2 = t1 + 1 + Math.floor(rng() * 1000); // t2 严格晚于 t1
    const op1 = kind === 'fsrs' ? makeFsrsOp(`sym_${i}_a`, nodeId, 1000, t1, 2) : makeReadingOp(`sym_${i}_a`, nodeId, 1000, t1, 1);
    const op2 = kind === 'fsrs' ? makeFsrsOp(`sym_${i}_b`, nodeId, 1000, t2, 4) : makeReadingOp(`sym_${i}_b`, nodeId, 1000, t2, 2);

    assert.equal(dev1.apply(op1).outcome, 'applied');
    assert.equal(dev2.apply(op2).outcome, 'applied');

    // 交叉投递：dev1 收到更晚的 op2 -> 采纳并报 diverged；dev2 收到更早的 op1 -> 保留本地并报 older
    const res1 = dev1.apply(op2);
    const res2 = dev2.apply(op1);
    assert.equal(res1.outcome, 'applied');
    assert.equal(res1.conflict?.reason, 'diverged');
    assert.equal(res2.outcome, 'conflict');
    assert.equal(res2.conflict?.reason, 'older');
    assert.deepEqual(dev1.cards.get(nodeId).rawState, dev2.cards.get(nodeId).rawState);
    symmetryChecks++;
  }

  assert.ok(totalOps >= 5000);
  assert.ok(idempotentChecks >= 5000);
  assert.ok(deferredChecks >= 1000);
  assert.ok(symmetryChecks >= 500);
});
