const test = require('node:test');
const assert = require('node:assert/strict');
const { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  Repository,
  validateSnapshot,
  openLibraryV48,
  importAnkiExport,
  optimizeParameters,
  collectSyncOps,
  collectSyncIds,
  applySyncOps,
  optimizationFingerprint,
  appendSyncOp,
} = require('../dist/storage-test.cjs');
const { createHash } = require('node:crypto');

const day = 86400000;
const { DatabaseSync } = require('node:sqlite');

test('旧库回填中途失败时分段、事件游标和完成标记一起回滚', async context => {
  const { repository, libraryDir, backupDir } = await fixture(context);
  repository.db.exec(`
    UPDATE review_log SET details=json_remove(details,'$.training');
    DELETE FROM settings WHERE key='ankiTrainingContextV1';
    CREATE TRIGGER fail_requeue BEFORE INSERT ON sync_op_stream
      WHEN NEW.kind='review' BEGIN SELECT RAISE(ABORT,'requeue interrupted'); END;
  `);
  const stream = 'SELECT seq,event_id FROM sync_op_stream ORDER BY seq';
  const before = repository.query(stream).all();
  repository.close();
  await assert.rejects(openLibraryV48(libraryDir,backupDir,Date.now()), /requeue interrupted/);
  const main = new DatabaseSync(join(libraryDir,'library.sqlite'));
  const history = new DatabaseSync(join(libraryDir,'history.sqlite'));
  try {
    assert.deepEqual(main.prepare(stream).all(),before);
    assert.equal(main.prepare("SELECT value FROM settings WHERE key='ankiTrainingContextV1'").get(),undefined);
    assert.equal(history.prepare("SELECT count(*) AS total FROM review_log WHERE json_type(details,'$.training') IS NOT NULL").get().total,0);
    main.exec('DROP TRIGGER fail_requeue');
  } finally { history.close(); main.close(); }
  const reopened = (await openLibraryV48(libraryDir,backupDir,Date.now())).repository;
  try {
    assert.equal((await optimizeParameters(reopened,options())).trainingItemCount,89);
  } finally { reopened.close(); }
});
const dayStart = Date.parse('2026-03-02T04:00:00+08:00');
const cutoff = dayStart - 3 * day;

function event(id, cid, type, ease = 3, factor = 2500) {
  return { id, cid, type, ease, factor, time: 1200, ivl: 1, lastIvl: 1 };
}

function logsFor(index) {
  const cid = 1700000001000 + index;
  if (index === 1) {
    const base = dayStart + 100 * day + 100;
    return [
      ...Array.from({ length: 10 }, (_, j) => event(base + j * day, cid, j ? 1 : 0)),
      event(base + 20 * day, cid, 4, 0, 0),
    ];
  }
  if (index === 2) {
    const oldBase = dayStart + 120 * day + 100;
    const fresh = dayStart + 140 * day + 100;
    return [
      ...Array.from({ length: 10 }, (_, j) => event(oldBase + j * day, cid, j ? 1 : 0)),
      event(oldBase + 15 * day, cid, 4, 0, 0),
      event(fresh, cid, 0),
      ...Array.from({ length: 9 }, (_, j) => event(fresh + (j + 1) * day, cid, 1)),
    ];
  }
  if (index === 3) {
    const base = dayStart + 160 * day + 100;
    return [
      ...Array.from({ length: 10 }, (_, j) => event(base + j * day, cid, j ? 1 : 0)),
      event(base + 11 * day, cid, 4, 3),
      event(base + 12 * day, cid, 5, 3),
    ];
  }
  if (index === 4) {
    return [
      event(dayStart - 1, cid, 0),
      event(dayStart + 999, cid, 1),
      ...Array.from({ length: 8 }, (_, j) => event(dayStart + (j + 1) * day + 1000, cid, 1)),
    ];
  }
  if (index === 5) {
    return [
      event(dayStart - 10 * day + 100, cid, 0),
      ...Array.from({ length: 10 }, (_, j) => event(dayStart - 2 * day + j * day + 200, cid, 1)),
    ];
  }
  const base = dayStart + (index + 10) * day + 100 + index * 7;
  return Array.from({ length: 10 }, (_, j) => event(base + j * day, cid, j ? 1 : 0));
}

async function fixture(t, legacy = false) {
  const root = mkdtempSync(join(tmpdir(), 'kn-anki-context-'));
  const media = join(root, 'media');
  mkdirSync(media);
  const cards = [];
  const logs = [];
  for (let index = 0; index < 12; index++) {
    const cid = 1700000001000 + index;
    logs.push(...logsFor(index));
    const card = {
      id: cid,
      nid: index + 1,
      mid: 3,
      did: 100,
      ord: 0,
      mod: dayStart / 1000,
      type: 2,
      queue: 2,
      due: 99,
      ivl: 1,
      reps: 10,
      lapses: 0,
      left: 0,
      data: '{}',
    };
    cards.push({
      card,
      noteId: card.nid,
      modelId: 3,
      title: 'card-' + index,
      question: 'card-' + index,
      answer: 'A',
      memory: { stability: 4, difficulty: 6 },
      fields: { Front: 'card-' + index, Back: 'A' },
      tags: [],
      rawQuestion: 'card-' + index,
      rawAnswer: 'A',
    });
  }
  const save = (file, value) => writeFileSync(join(root, file), JSON.stringify(value));
  save('objects.json', {
    collectionCreatedAt: 1,
    profile: 'synthetic',
    today: 100,
    dayCutoff: (dayStart + 200 * day) / 1000,
    decks: [{ id: 100, name: 'Synthetic', conf: 1 }],
    deckConfigs: [{ id: 1, desiredRetention: 0.9, new: { delays: [1, 10] }, lapse: { delays: [10] } }],
    models: [],
  });
  save('manifest.json', { cards: cards.length, reviews: logs.length, mediaNames: [], reconstructedMemoryStates: 0 });
  writeFileSync(join(root, 'cards.jsonl'), cards.map(row => JSON.stringify(row)).join('\n') + '\n');
  writeFileSync(join(root, 'reviews.jsonl'), logs.map(row => JSON.stringify(row)).join('\n') + '\n');
  const libraryDir = join(root, 'lib');
  const backupDir = join(root, 'backup');
  const repository = legacy ? new Repository(libraryDir) : (await openLibraryV48(libraryDir, backupDir, dayStart + 200 * day)).repository;
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const report = importAnkiExport(repository, root, media);
  assert.equal(report.cards, cards.length);
  assert.equal(report.linkedHistory, logs.length);
  return { repository, libraryDir, backupDir, root };
}

// 同步两端来自同一资料库。分别导入同一个 Anki 文件会产生两套独立的卡片 ID。
async function syncedPair(t) {
  const { repository, root, libraryDir, backupDir } = await fixture(t);
  repository.close();
  const peerRoot = mkdtempSync(join(tmpdir(), 'kn-anki-peer-'));
  t.after(() => rmSync(peerRoot, { recursive: true, force: true }));
  const peerDir = join(peerRoot, 'lib');
  cpSync(libraryDir, peerDir, { recursive: true });
  const open = async (dir, backup) => (await openLibraryV48(dir, backup, dayStart + 200 * day)).repository;
  return {
    root,
    libraryDir,
    backupDir,
    source: await open(libraryDir, backupDir),
    peer: await open(peerDir, join(peerRoot, 'backup')),
  };
}

function options() {
  return {
    folderId: null,
    modelVersion: 'FSRS-6',
    enableShortTerm: true,
    currentWeights: null,
    timezone: 'Asia/Shanghai',
    nextDayStartsAt: 4,
    ignoreRevlogsBefore: cutoff,
  };
}

test('后续追加无评分重置后，同一评分携带新边界，重复或乱序重放不恢复旧段', async context => {
  const { source, peer, libraryDir, backupDir } = await syncedPair(context);
  let active = source;
  try {
    const count = async db => (await optimizeParameters(db, options())).trainingItemCount;
    const schedule = () => peer.query('SELECT * FROM review_cards ORDER BY node_id').all();
    const before = schedule();
    const cid = 1700000001000;
    const latest = logsFor(0).at(-1).id;
    const original = collectSyncOps(active, collectSyncIds(active, true)).find(op => op.reviewedAt === latest);
    const append = async logs => {
      const cursor = active.sync.maxSyncOpSeq();
      const link = active.query('SELECT system, node_id FROM external_links WHERE external_id=?').get('card:' + cid);
      const sourceKey = link.system, nodeId = link.node_id;
      for (const row of logs) {
        active.query(`INSERT INTO anki_review_log(source_key,review_id,card_id,node_id,reviewed_at,raw)
          VALUES(?,?,?,?,?,?) ON CONFLICT(source_key,review_id) DO UPDATE SET node_id=COALESCE(anki_review_log.node_id,excluded.node_id)`)
          .run(sourceKey, String(row.id), String(cid), nodeId, Number(row.id), JSON.stringify(row));
        if (row.ease >= 1 && row.ease <= 4) {
          const eventId = 'anki:' + createHash('sha256').update(`${sourceKey}:${nodeId}:${row.id}`).digest('hex');
          const inserted = active.query(`INSERT OR IGNORE INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details)
            VALUES(?,?,?,?,?,?,?,?)`).run(eventId, nodeId, Number(row.id), row.ease, 'anki:historical', 'null', 'null', JSON.stringify({ sourceKey, anki: row }));
          if (inserted.changes) appendSyncOp(active, 'review', eventId);
        }
      }
      active.query("DELETE FROM settings WHERE key='ankiTrainingContextV1'").run();
      active.close();
      active = (await openLibraryV48(libraryDir, backupDir, dayStart + 200 * day)).repository;
      const page = active.sync.syncOpWindow(cursor, 100, true);
      return collectSyncOps(active, page.ids).filter(op => op.kind === 'fsrs');
    };
    peer.db.exec('DELETE FROM anki_review_log');
    assert.equal(await count(peer), 89);
    const reset = event(latest + day, cid, 4, 0, 0);
    const delta = await append([reset]);
    assert.deepEqual(delta.map(op => op.id), [original.id]);
    assert.equal(await count(active), 80);
    assert.equal(applySyncOps(peer, delta).applied, 1);
    assert.equal(await count(peer), 80);
    const cursor = peer.sync.maxSyncOpSeq();
    assert.equal(applySyncOps(peer, [original, ...delta]).applied, 0);
    assert.equal(peer.sync.maxSyncOpSeq(), cursor);
    assert.deepEqual(await append([reset]), []);
    assert.equal(optimizationFingerprint(active, options()), optimizationFingerprint(peer, options()));
    const fresh = await append([event(latest + 3 * day, cid, 1), event(latest + 2 * day, cid, 0)]);
    applySyncOps(peer, fresh.toReversed());
    applySyncOps(peer, delta);
    assert.equal(await count(active), 81);
    assert.equal(await count(peer), 81);
    assert.deepEqual(schedule(), before);
  } finally {
    peer.close();
    active.close();
  }
});

test('已有 Anki 评分只补缺失分段，重发不重复入账或改排程', async context => {
  const { source, peer } = await syncedPair(context);
  try {
    const collect = db => collectSyncOps(db, collectSyncIds(db, true)).filter(op => op.kind === 'fsrs');
    const wire = JSON.parse(JSON.stringify(collect(source)));
    const expected = await optimizeParameters(source, options());
    const schedule = () => peer.query('SELECT * FROM review_cards ORDER BY node_id').all();
    const before = schedule();
    peer.db.exec("DELETE FROM anki_review_log; DELETE FROM review_log; DELETE FROM sync_op_stream WHERE kind='review'");
    const legacy = wire.map(op => {
      const details = JSON.parse(op.details);
      delete details.training;
      return { ...op, details: JSON.stringify(details) };
    });
    applySyncOps(peer, legacy);
    assert.equal((await optimizeParameters(peer, options())).trainingItemCount, 99);
    const carrier = wire.find(op => JSON.parse(op.details).training?.segmentStart === dayStart - 1);
    const alter = fields => ({ ...carrier, details: JSON.stringify({ ...JSON.parse(carrier.details), ...fields }) });
    const invalid = [
      alter({ sourceKey: 'wrong' }),
      alter({ training: { segmentStart: carrier.reviewedAt + 1 } }),
      alter({ training: { segmentStart: 0 } }),
      { ...carrier, nodeId: wire.find(op => op.nodeId !== carrier.nodeId).nodeId },
    ];
    assert.equal(applySyncOps(peer, invalid).applied, 0);
    const sequence = () => peer.query('SELECT max(seq) AS seq FROM sync_op_stream').get().seq;
    const prior = sequence();
    assert.equal(applySyncOps(peer, wire.toReversed()).applied, 12);
    const latest = sequence();
    assert.ok(latest > prior);
    assert.equal(applySyncOps(peer, [alter({ training: { segmentStart: null } }), ...wire, ...legacy]).applied, 0);
    assert.equal(sequence(), latest);
    assert.deepEqual(collect(peer), wire);
    assert.deepEqual(schedule(), before);
    const result = await optimizeParameters(peer, options());
    assert.equal(result.trainingItemCount, 89);
    assert.deepEqual(result.weights, expected.weights);
    assert.equal(optimizationFingerprint(peer, options()), optimizationFingerprint(source, options()));
  } finally {
    peer.close();
    source.close();
  }
});

test('Anki 训练上下文保留末段、重置、截止、整秒边界并继续排除 type 4/5', async t => {
  const { repository } = await fixture(t);
  const contexts = repository
    .query(
      `SELECT json_extract(details,'$.training.segmentStart') AS segmentStart
       FROM review_log WHERE json_extract(details,'$.training') IS NOT NULL`,
    )
    .all()
    .map(row => row.segmentStart);
  assert.ok(contexts.includes(null));
  assert.ok(contexts.includes(dayStart - 1));
  const result = await optimizeParameters(repository, options());
  assert.equal(result.trainingItemCount, 89);
  assert.equal(result.cardCount, 10);
  repository.close();
});

test('同步事件携带训练上下文，移除原始 Anki 表后训练结果不变，旧库可回填', async t => {
  const { repository, libraryDir, backupDir } = await fixture(t);
  const before = await optimizeParameters(repository, options());
  const ops = collectSyncOps(repository, collectSyncIds(repository, true)).filter(op => op.kind === 'fsrs');
  assert.ok(ops.some(op => JSON.parse(op.details).training?.segmentStart === dayStart - 1));
  const wire = JSON.parse(JSON.stringify(ops));
  assert.ok(wire.some(op => JSON.parse(op.details).training?.segmentStart === dayStart - 1));

  const removed = repository
    .query("UPDATE review_log SET details=json_remove(details,'$.training') WHERE details LIKE '%\"training\":%'")
    .run();
  assert.ok(removed.changes > 0);
  repository.query("DELETE FROM settings WHERE key='ankiTrainingContextV1'").run();
  repository.close();
  const copyRoot = mkdtempSync(join(tmpdir(), 'kn-anki-context-copy-'));
  const copyLibrary = join(copyRoot, 'lib');
  const copyBackup = join(copyRoot, 'backup');
  cpSync(libraryDir, copyLibrary, { recursive: true });
  const reopened = (await openLibraryV48(copyLibrary, copyBackup, dayStart + 200 * day)).repository;
  t.after(() => {
    reopened.close();
    rmSync(copyRoot, { recursive: true, force: true });
  });
  assert.ok(
    reopened
      .query("SELECT 1 FROM review_log WHERE json_extract(details,'$.training.segmentStart') IS NOT NULL LIMIT 1")
      .get(),
  );
  reopened.query('DELETE FROM anki_review_log').run();
  const after = await optimizeParameters(reopened, options());
  assert.equal(after.trainingItemCount, before.trainingItemCount);
});

function trainingState(dir) {
  const db = new DatabaseSync(join(dir, 'library.sqlite'), { readOnly: true });
  try {
    db.prepare('ATTACH DATABASE ? AS hist').run(join(dir, 'history.sqlite'));
    return {
      version: db.prepare('PRAGMA main.user_version').get().user_version,
      marker: db.prepare("SELECT value FROM settings WHERE key='ankiTrainingContextV1'").get()?.value,
      reviews: db.prepare('SELECT event_id,details FROM hist.review_log ORDER BY event_id').all(),
      originals: db.prepare('SELECT * FROM hist.anki_review_log ORDER BY review_id').all(),
      stream: db.prepare("SELECT event_id,seq FROM sync_op_stream WHERE kind='review' ORDER BY event_id").all(),
    };
  } finally { db.close(); }
}

test('47 版先备份未回填的 Anki 历史，失败不改库，成功只回填和重排队一次', async t => {
  const { repository, libraryDir, backupDir } = await fixture(t, true);
  repository.db.exec("UPDATE hist.review_log SET details=json_remove(details,'$.training'); DELETE FROM settings WHERE key='ankiTrainingContextV1'");
  repository.close();
  const before = trainingState(libraryDir);
  assert.equal(before.version, 47);
  assert.equal(before.marker, undefined);
  assert.ok(before.stream.length > 0);
  const occupied = backupDir + '-file';
  writeFileSync(occupied, 'occupied');
  await assert.rejects(openLibraryV48(libraryDir, occupied), { code: 'EEXIST' });
  assert.deepEqual(trainingState(libraryDir), before);
  const opened = await openLibraryV48(libraryDir, backupDir);
  opened.repository.close();
  assert.deepEqual(trainingState(await validateSnapshot(opened.backup)), before);
  const upgraded = trainingState(libraryDir);
  assert.equal(upgraded.version, 48);
  assert.equal(upgraded.marker, 'true');
  assert.deepEqual(upgraded.originals, before.originals);
  const changed = upgraded.reviews.filter((row,i) => before.reviews[i].details !== row.details);
  assert.ok(changed.length > 0);
  assert.ok(changed.every(row => JSON.parse(row.details).training));
  assert.deepEqual(upgraded.stream.filter((row,i) => row.seq !== before.stream[i].seq).map(row => row.event_id),
    changed.map(row => row.event_id));
  const reopened = await openLibraryV48(libraryDir, backupDir);
  reopened.repository.close();
  assert.equal(reopened.backup, null);
  assert.deepEqual(trainingState(libraryDir), upgraded);
});
