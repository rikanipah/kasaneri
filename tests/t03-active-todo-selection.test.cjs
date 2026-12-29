const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

test('推送外多选主动待办评价：支持未到期卡、不耗每日配额、FIFO 置尾、单卡置尾空转及撤销', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-active-todo-'));
  const repository = new Repository(dir);
  try {
    const now = Date.UTC(2026, 6, 10, 12, 0, 0);
    const dayMs = 86400000;
    const service = await StudyService.create(repository, () => now);
    const cfg = service.config();
    await service.saveConfig({ ...cfg.settings, readingPerDay: 1 }, cfg.shortcuts);

    const folder = repository.create({ kind: 'folder', title: '主动评价目录' }).node;
    await service.hierarchyChanged();

    const mk = (kind, title, dueOffsetDays) => {
      const node = repository.create({ kind, parentId: folder.id, title }).node;
      repository.save({ id: node.id, revision: 0, content: title, answer: kind === 'cloze' ? 'Ans' : '' });
      service.register(node.id);
      if (kind === 'cloze') {
        repository.query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(node.id);
        repository.query('INSERT OR REPLACE INTO reading_state(node_id,due_at,enabled,reps) VALUES(?,?,1,0)').run(node.id, now + dueOffsetDays * dayMs);
      } else {
        repository.query('UPDATE reading_state SET due_at=?,enabled=1 WHERE node_id=?').run(now + dueOffsetDays * dayMs, node.id);
      }
      return node;
    };

    const cardA = mk('topic', '未到期A', 5);
    const cardB = mk('material', '未到期B', 7);
    const cardC = mk('cloze', '未到期C', 9);
    const duePushCard = mk('topic', '正常到期卡', -1);

    const reviewingCloze = repository.create({ kind: 'cloze', parentId: folder.id, title: '复习中卡' }).node;
    repository.save({ id: reviewingCloze.id, revision: 0, content: 'R', answer: 'A' });
    service.register(reviewingCloze.id);
    service.setEnabled(reviewingCloze.id, true);

    const heldCard = mk('topic', '留存卡', 0);
    service.setHold(heldCard.id, true);

    // 全部不可评价时明确报错
    assert.throws(
      () => service.start(null, 'reading', [reviewingCloze.id, heldCard.id]),
      /所选卡片当前均不可待办评价/,
    );

    // 发起多选主动待办评价临时队列（自动过滤复习中与留存卡）
    let snap = service.start(null, 'reading', [cardA.id, cardB.id, cardC.id, reviewingCloze.id, heldCard.id]);
    assert.equal(snap.folderTitle, '主动待办评价');
    assert.equal(snap.counts.readingDue, 3);
    assert.equal(snap.item.id, cardA.id);

    // A 置于末尾 → 推进到 B，且不写 reading_log
    const logsBeforeSoon = repository.query('SELECT COUNT(*) AS n FROM reading_log').get().n;
    snap = service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'soon' });
    assert.equal(snap.item.id, cardB.id);
    assert.equal(repository.query('SELECT COUNT(*) AS n FROM reading_log').get().n, logsBeforeSoon);

    // B 也置于末尾 → 推进到 C（deferred 队列 FIFO 为 A → B）
    snap = service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'soon' });
    assert.equal(snap.item.id, cardC.id);

    // 撤销 B 置于末尾 → 回到 B
    snap = service.unqueue(cardB.id, snap.sessionId);
    assert.equal(snap.item.id, cardB.id);

    // 评价 B（读完）→ 推进到 C，并核验未消耗每日推送配额
    snap = service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'read' });
    assert.equal(snap.item.id, cardC.id);
    assert.equal(snap.completed, 1);

    // 评价 C（稍后）→ 常规队列耗尽，回到 FIFO 置尾的 A
    snap = service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'later' });
    assert.equal(snap.item.id, cardA.id);
    assert.equal(snap.counts.readingDue, 1);

    // 仅剩最后 1 张 A 时，「置于末尾」必须空转（token 不变、不写日志）
    const tokenBeforeSingleSoon = snap.item.token;
    snap = service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'soon' });
    assert.equal(snap.item.id, cardA.id);
    assert.equal(snap.item.token, tokenBeforeSingleSoon);

    // 完成最后 1 张 A → 临时队列结束
    snap = service.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action: 'dismiss' });
    assert.equal(snap.item, null);
    assert.equal(snap.completed, 3);
    service.stop('reading');

    // 验证上述 3 次推送外评价（source='tree'）均未消耗每日 1 张的推送额度：正常推送仍可出 duePushCard
    const pushSnap = service.start(folder.id, 'reading');
    assert.equal(pushSnap.item?.id, duePushCard.id);
    service.stop('reading');
  } finally {
    repository.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
