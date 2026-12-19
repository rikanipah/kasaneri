const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService } = require('../dist/storage-test.cjs');

const scratch = mkdtempSync(join(tmpdir(), 'kn-inc-counts-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));

const DAY = 86400000;

async function makeReviewFixture(name, count, now) {
  const dir = join(scratch, name);
  const repo = new Repository(dir, join(dir, 'trash'));
  repo.ensureDefaultFolder();
  await StudyService.create(repo);
  const iso = new Date(now - 30 * DAY).toISOString();
  repo.transaction(() => {
    repo.db
      .prepare(
        "INSERT INTO nodes(id,kind,title,content,answer,position,revision,metadata,created_at,updated_at) VALUES('f-rev','folder','F','','',0,1,'{}',?,?)",
      )
      .run(iso, iso);
    repo.db
      .prepare(
        "INSERT INTO review_decks(id,title,position,created_at,updated_at) VALUES('review-deck:d1','D1',0,?,?),('review-deck:d2','D2',1,?,?)",
      )
      .run(now, now, now, now);
    const putNode = repo.db.prepare(
      `INSERT INTO nodes(id,parent_id,kind,title,content,answer,position,revision,metadata,created_at,updated_at,folder_id,study_ready,push_ready,priority)
       VALUES(?,'f-rev','cloze',?,'q','a',?,1,'{}',?,?,'f-rev',1,1,NULL)`,
    );
    const putCard = repo.db.prepare(
      `INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,buried_until,learning_step,day_learning,review_deck_id,reps,lapses,scheduled_days,stability,difficulty,last_review_at)
       VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6',?,?,1,1,?,2,0,0,0,?,2,0,10,4,5,?)`,
    );
    const putRead = repo.db.prepare(
      `INSERT INTO reading_state(node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,reading_position,postponed_at,buried_until)
       VALUES(?,?,86400000,0,NULL,0,1,0,0,0)`,
    );
    for (let i = 0; i < count; i++) {
      const id = 'rc-' + String(i).padStart(5, '0');
      const deckId = i % 2 === 0 ? 'review-deck:d1' : 'review-deck:d2';
      const due = i === count - 1 ? now + 5000 : now - (count - i) * 1000;
      const state = JSON.stringify({
        cardId: id,
        state: 2,
        dueAt: new Date(due).toISOString(),
        stability: 4,
        difficulty: 5,
        reps: 2,
        lapses: 0,
        scheduledDays: 10,
        lastReviewAt: iso,
      });
      putNode.run(id, id, i, iso, iso);
      putCard.run(id, state, due, now, deckId, now - 10 * DAY);
      putRead.run(id, now);
    }
  });
  return { dir, repo };
}

async function makeReadingFixture(name, count, now) {
  const dir = join(scratch, name);
  const repo = new Repository(dir, join(dir, 'trash'));
  repo.ensureDefaultFolder();
  await StudyService.create(repo);
  const iso = new Date(now - 30 * DAY).toISOString();
  repo.transaction(() => {
    repo.db
      .prepare(
        "INSERT INTO nodes(id,parent_id,kind,title,content,answer,position,revision,metadata,created_at,updated_at) VALUES('f-parent',NULL,'folder','Parent','','',0,1,'{}',?,?),('f-child','f-parent','folder','Child','','',1,1,'{}',?,?)",
      )
      .run(iso, iso, iso, iso);
    const putNode = repo.db.prepare(
      `INSERT INTO nodes(id,parent_id,kind,title,content,answer,position,revision,metadata,created_at,updated_at,folder_id,study_ready,push_ready,priority)
       VALUES(?,?,'material',?,'body','',?,1,'{}',?,?,?,1,1,NULL)`,
    );
    const putRead = repo.db.prepare(
      `INSERT INTO reading_state(node_id,due_at,interval_ms,reps,last_read_at,enabled,revision,reading_position,postponed_at,buried_until)
       VALUES(?,?,86400000,1,?,1,1,0,0,0)`,
    );
    for (let i = 0; i < count; i++) {
      const id = 'rd-' + String(i).padStart(5, '0');
      const fid = i % 2 === 0 ? 'f-parent' : 'f-child';
      const due = i === count - 1 ? now + 5000 : now - (count - i) * 1000;
      putNode.run(id, fid, id, i, iso, iso, fid);
      putRead.run(id, due, now - DAY);
    }
  });
  return { dir, repo };
}

test('复习精确增量计数：评分、重来、撤销、外部写入与未来到期边界均与精确全算完全一致', async () => {
  let clock = new Date('2026-12-13T10:00:00+08:00').getTime();
  const { dir, repo } = await makeReviewFixture('rev-inc', 4110, clock);
  const repo2 = new Repository(dir, join(dir, 'trash'));
  try {
    const study = await StudyService.create(repo, () => clock);
    const freshCounts = async () => {
      const ref = await StudyService.create(repo2, () => clock);
      return ref.start(null, 'cards').counts;
    };

    let snap = study.start(null, 'cards');
    assert.deepEqual(snap.counts, await freshCounts());

    for (const rating of [3, 1, 3, 4, 2, 3]) {
      snap = study.grade({
        sessionId: snap.sessionId,
        token: snap.item.token,
        revision: snap.item.revision,
        rating,
      });
      assert.deepEqual(snap.counts, await freshCounts());
    }

    for (let i = 0; i < 3; i++) {
      snap = study.undo();
      assert.deepEqual(snap.counts, await freshCounts());
    }

    // 另一连接写入应经 data_version 立即失效并重算
    repo2.query("UPDATE review_cards SET enabled=0 WHERE node_id='rc-00050'").run();
    assert.deepEqual(study.snapshot('cards').counts, await freshCounts());

    // 时钟跨越未来到期边界（+5000 ms）应立即识别新到期卡
    clock += 6000;
    assert.deepEqual(study.snapshot('cards').counts, await freshCounts());
  } finally {
    repo2.close();
    repo.close();
  }
});

test('待办精确增量计数：读完、稍后、很快、完成、撤销、外部写入与未来到期边界均与精确全算完全一致', async () => {
  let clock = new Date('2026-12-13T10:00:00+08:00').getTime();
  const { dir, repo } = await makeReadingFixture('read-inc', 4110, clock);
  const repo2 = new Repository(dir, join(dir, 'trash'));
  try {
    const study = await StudyService.create(repo, () => clock);
    const freshCounts = async () => {
      const ref = await StudyService.create(repo2, () => clock);
      return {
        session: ref.start(null, 'reading').counts,
        folders: ref.folderCounts(),
      };
    };

    let snap = study.start(null, 'reading');
    let expected = await freshCounts();
    assert.deepEqual(snap.counts, expected.session);
    assert.deepEqual(study.folderCounts(), expected.folders);

    for (const action of ['read', 'later', 'soon', 'dismiss', 'read']) {
      snap = study.grade({
        sessionId: snap.sessionId,
        token: snap.item.token,
        revision: snap.item.revision,
        action,
      });
      expected = await freshCounts();
      assert.deepEqual(snap.counts, expected.session);
      assert.deepEqual(study.folderCounts(), expected.folders);
    }

    for (let i = 0; i < 2; i++) {
      snap = study.undo();
      expected = await freshCounts();
      assert.deepEqual(snap.counts, expected.session);
      assert.deepEqual(study.folderCounts(), expected.folders);
    }

    // 另一连接写入应经 data_version 立即失效并重算
    repo2.query("UPDATE reading_state SET enabled=0 WHERE node_id='rd-00050'").run();
    expected = await freshCounts();
    assert.deepEqual(study.snapshot('reading').counts, expected.session);
    assert.deepEqual(study.folderCounts(), expected.folders);

    // 时钟跨越未来到期边界（+5000 ms）应立即识别新到期卡
    clock += 6000;
    expected = await freshCounts();
    assert.deepEqual(study.snapshot('reading').counts, expected.session);
    assert.deepEqual(study.folderCounts(), expected.folders);
  } finally {
    repo2.close();
    repo.close();
  }
});

test('复习撤销后另一连接停用刚放回队首的卡，重评不再展示它且计数与重建一致', async () => {
  const now = Date.UTC(2026, 11, 16, 4);
  const { dir, repo } = await makeReviewFixture('review-undo-disabled', 4110, now);
  const other = new Repository(dir, join(dir, 'trash'));
  try {
    const study = await StudyService.create(repo, () => now);
    let snap = study.start(null, 'cards');
    const grade = () => study.grade({
      sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3,
    });
    const first = snap.item.id;
    snap = grade();
    const next = snap.item.id;
    assert.notEqual(first, next);
    snap = study.undo();
    assert.equal(snap.item.id, first);
    assert.equal(other.query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(next).changes, 1);
    snap = grade();
    assert.ok(![first, next].includes(snap.item.id));
    const reference = (await StudyService.create(other, () => now)).start(null, 'cards');
    assert.deepEqual(snap.counts, reference.counts);
  } finally {
    other.close();
    repo.close();
  }
});

test('复习积压队列连续撤销再重评，保留已展示的下一张卡和未处理顺序', async () => {
  const now = Date.UTC(2026, 11, 16, 4);
  const { repo } = await makeReviewFixture('review-undo-order', 4110, now);
  try {
    const study = await StudyService.create(repo, () => now);
    let snap = study.start(null, 'cards');
    const grade = () => study.grade({
      sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3,
    });
    const first = snap.item.id;
    snap = grade();
    const second = snap.item.id;
    snap = grade();
    const third = snap.item.id;
    assert.equal(new Set([first, second, third]).size, 3);
    const counts = snap.counts;
    snap = study.undo();
    assert.equal(snap.item.id, second);
    snap = study.undo();
    assert.equal(snap.item.id, first);
    snap = grade();
    assert.equal(snap.item.id, second);
    snap = grade();
    assert.equal(snap.item.id, third);
    assert.deepEqual(snap.counts, counts);
    snap = grade();
    assert.ok(![first, second, third].includes(snap.item.id));
  } finally {
    repo.close();
  }
});

test('复习评价后计数缓存失效，撤销再评仍先给出未作答的下一张', async () => {
  const now = Date.UTC(2026, 11, 16, 4);
  const { repo } = await makeReviewFixture('review-undo-after-write', 100, now);
  try {
    const study = await StudyService.create(repo, () => now);
    let snap = study.start(null, 'cards');
    const grade = rating => study.grade({
      sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating,
    });
    const first = snap.item.id;
    snap = grade(4);
    const second = snap.item.id;
    repo.setSetting('lastNode', second);
    snap = study.undo();
    assert.equal(snap.item.id, first);
    snap = grade(2);
    assert.equal(snap.item.id, second);
    assert.equal(snap.counts.review, 98);
  } finally {
    repo.close();
  }
});
