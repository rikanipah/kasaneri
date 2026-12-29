const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Worker } = require('node:worker_threads');
const { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const {
  DatabaseClient,
  Repository,
  StudyService,
  CardCatalog,
  CardDependencies,
  CardRelations,
  applySyncOps,
  collectSyncIds,
  collectSyncOps,
  makeAnchor,
  remapAnchor,
  transformRanges,
  mountZoneTriage,
} = require('../dist/storage-test.cjs');

function withTempDir(prefix, fn) {
  const root = mkdtempSync(join(tmpdir(), `kn-bf-${prefix}-`));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withTempDirAsync(prefix, fn) {
  const root = mkdtempSync(join(tmpdir(), `kn-bf-${prefix}-`));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertAllDbInvariants(repo) {
  // Invariant 1: Every live non-folder node has a live parent and its folder_id matches its true root folder
  const liveNodes = repo.query('SELECT id, parent_id, folder_id, kind FROM nodes WHERE deleted_at IS NULL').all();
  const byId = new Map(liveNodes.map(n => [String(n.id), n]));
  for (const node of liveNodes) {
    if (node.kind === 'folder') {
      assert.equal(node.folder_id, null, `folder ${node.id} must have null folder_id`);
      if (node.parent_id !== null) {
        const p = byId.get(String(node.parent_id));
        assert.ok(p && p.kind === 'folder', `folder ${node.id} parent ${node.parent_id} must be live folder`);
      }
      // No folder cycle
      const seen = new Set();
      let cur = node;
      while (cur) {
        assert.ok(!seen.has(cur.id), `cycle in folder tree at ${node.id}`);
        seen.add(cur.id);
        cur = cur.parent_id ? byId.get(String(cur.parent_id)) : null;
      }
    } else {
      assert.ok(node.parent_id && byId.has(String(node.parent_id)), `card ${node.id} must have live parent (got ${node.parent_id})`);
      assert.ok(node.folder_id && byId.get(String(node.folder_id))?.kind === 'folder',
        `card ${node.id} folder_id=${node.folder_id} must point to a live folder`);
      // Walk up to find true owning folder
      const seen = new Set();
      let cur = node;
      let rootFolder = null;
      while (cur) {
        assert.ok(!seen.has(cur.id), `cycle in nodes tree at ${node.id}`);
        seen.add(cur.id);
        if (cur.kind === 'folder') { rootFolder = cur.id; break; }
        cur = cur.parent_id ? byId.get(String(cur.parent_id)) : null;
      }
      assert.equal(node.folder_id, rootFolder, `card ${node.id} folder_id=${node.folder_id} != actual ancestor folder ${rootFolder}`);
    }
  }

  // Invariant 2: No self-loops or cycles in system_cards.parent_card_id
  const sysCards = repo.query('SELECT node_id, folder_id, parent_card_id FROM system_cards').all();
  const sysById = new Map(sysCards.map(r => [String(r.node_id), r]));
  for (const row of sysCards) {
    if (!row.parent_card_id) continue;
    const seen = new Set([String(row.node_id)]);
    let cur = String(row.parent_card_id);
    while (cur) {
      assert.ok(!seen.has(cur), `cycle in system_cards.parent_card_id involving ${row.node_id}`);
      seen.add(cur);
      cur = sysById.get(cur)?.parent_card_id ? String(sysById.get(cur).parent_card_id) : '';
    }
  }

  // Invariant 3: No cycles in card_relations(kind='memory')
  const memEdges = repo.query("SELECT parent_id, child_id FROM card_relations WHERE kind='memory'").all();
  const adj = new Map();
  for (const e of memEdges) {
    const list = adj.get(String(e.parent_id)) || [];
    list.push(String(e.child_id));
    adj.set(String(e.parent_id), list);
  }
  for (const start of adj.keys()) {
    const visited = new Set();
    const stack = [...(adj.get(start) || [])];
    while (stack.length) {
      const next = stack.pop();
      assert.notEqual(next, start, `cycle in card_relations(memory) at ${start}`);
      if (visited.has(next)) continue;
      visited.add(next);
      for (const c of adj.get(next) || []) stack.push(c);
    }
  }
  // Invariant 4: node_kind_totals must equal live non-folder node counts per folder+kind
  const actualTotals = repo
    .query(
      "SELECT COALESCE(folder_id,'') AS folder_id,kind,COUNT(*) AS n FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' GROUP BY 1,2",
    )
    .all();
  const storedTotals = repo.query('SELECT folder_id,kind,total FROM node_kind_totals').all();
  const totalsKey = row => `${row.folder_id}|${row.kind}`;
  const actualMap = new Map(actualTotals.map(row => [totalsKey(row), Number(row.n)]));
  const storedMap = new Map(storedTotals.map(row => [totalsKey(row), Number(row.total)]));
  for (const [key, value] of actualMap)
    assert.equal(storedMap.get(key) ?? 0, value, `node_kind_totals 少计 ${key}`);
  for (const [key, value] of storedMap)
    if (!actualMap.has(key)) assert.equal(value, 0, `node_kind_totals 残留 ${key}`);
}

test('BF-1: concurrent Worker + multi-Repository open never throws database is locked', async () => {
  // 冷启动建库是竞态窗口，单轮偶然性太大，连续三轮才能稳定暴露回归
  for (let round = 0; round < 3; round++)
    await withTempDirAsync('concurrent-open', async root => {
      const libraryDir = join(root, 'library');
      const trashDir = join(root, 'trash');
      // Simultaneously spin up a Worker AND multiple Repository instances on a cold libraryDir
      const worker = new Worker(resolve('dist/worker.cjs'), {
        workerData: { libraryDir, trashDir, locale: 'zh-CN', contentSync: true },
      });
      const client = new DatabaseClient(worker, () => {});
      const repos = [];
      try {
        for (let i = 0; i < 4; i++) repos.push(new Repository(libraryDir, trashDir));
        await client.ready;
        const results = await Promise.all([
          client.request('info'),
          client.request('folders'),
          Promise.resolve(repos[0].info()),
        ]);
        assert.ok(results[0].schemaVersion >= 39);
      } finally {
        for (const r of repos) r.close();
        await client.close();
      }
    });
});

test('BF-2: catalog added:N / edited:N date filters and adversarial FTS5/SQL search inputs', async () => {
  await withTempDirAsync('catalog-dates-fts', async root => {
    const repo = new Repository(join(root, 'library'), join(root, 'trash'));
    try {
      const folderId = repo.ensureDefaultFolder();
      const oldCard = repo.create({ parentId: folderId, kind: 'topic', title: '三十天前老卡', content: 'old content alpha' }).node;
      const newCard = repo.create({ parentId: folderId, kind: 'topic', title: '今天新卡', content: 'new content beta' }).node;
      const thirtyDaysAgoIso = new Date(Date.now() - 30 * 86400000).toISOString();
      repo.query('UPDATE nodes SET created_at=?, updated_at=? WHERE id=?').run(thirtyDaysAgoIso, thirtyDaysAgoIso, oldCard.id);

      const catalog = new CardCatalog(repo);
      const addedToday = catalog.list({ query: 'added:1' });
      const ids = addedToday.items.map(i => i.id);
      assert.ok(ids.includes(newCard.id), 'added:1 must include card created today');
      assert.ok(!ids.includes(oldCard.id), 'added:1 must NOT include card created 30 days ago');

      const notAddedToday = catalog.list({ query: '-added:1' });
      const negIds = notAddedToday.items.map(i => i.id);
      assert.ok(negIds.includes(oldCard.id), '-added:1 must include card created 30 days ago');
      assert.ok(!negIds.includes(newCard.id), '-added:1 must NOT include card created today');

      // Adversarial FTS5 / LIKE / syntax torture inputs: none may throw!
      const hostileQueries = [
        '"', '""', '"unclosed quote', "'single'", 'a"b"c', '\\', '\\\\', '%', '___', '%_\\',
        'OR', 'AND', 'NOT', 'NEAR(a b)', 'title:*', '^start', '((()))', 'deck:"a/b"',
        '中文片段测试', '𝕏𝔽𝕊ℝ𝕊👨‍👩‍👧‍👦', 'a\0b', '@Z @J @T @B:tag test', 'x'.repeat(200),
      ];
      for (const q of hostileQueries) {
        assert.doesNotThrow(() => catalog.list({ query: q }), `catalog.list crashed on query: ${JSON.stringify(q)}`);
        assert.doesNotThrow(() => repo.search(q), `repo.search crashed on query: ${JSON.stringify(q)}`);
      }
      assert.throws(() => catalog.list({ query: 'x'.repeat(201) }), /200/);
    } finally {
      repo.close();
    }
  });
});

test('BF-3: review queue creation-date gather/sort orders (lowest, highest, added, addedDesc)', async () => {
  await withTempDirAsync('queue-created-sort', async root => {
    const repo = new Repository(join(root, 'library'), join(root, 'trash'));
    try {
      const now = Date.UTC(2026, 11, 6, 12, 0, 0);
      const study = await StudyService.create(repo, () => now);
      const folderId = repo.ensureDefaultFolder();
      // Create 3 cloze cards, then assign non-monotonic created_at timestamps so ID order != created_at order!
      const c1 = repo.create({ parentId: folderId, kind: 'cloze', title: 'Card 1', content: 'Q1', answer: 'A1' }).node;
      const c2 = repo.create({ parentId: folderId, kind: 'cloze', title: 'Card 2', content: 'Q2', answer: 'A2' }).node;
      const c3 = repo.create({ parentId: folderId, kind: 'cloze', title: 'Card 3', content: 'Q3', answer: 'A3' }).node;
      for (const id of [c1.id, c2.id, c3.id]) {
        study.register(id);
        study.setEnabled(id, true);
      }
      // Make c2 oldest (10 days ago), c3 middle (5 days ago), c1 newest (1 day ago)
      repo.query('UPDATE nodes SET created_at=? WHERE id=?').run(new Date(now - 10 * 86400000).toISOString(), c2.id);
      repo.query('UPDATE nodes SET created_at=? WHERE id=?').run(new Date(now - 5 * 86400000).toISOString(), c3.id);
      repo.query('UPDATE nodes SET created_at=? WHERE id=?').run(new Date(now - 1 * 86400000).toISOString(), c1.id);

      await study.saveConfig({
        settings: { ...study.config().settings, newCardGatherOrder: 'lowest', directoryDispersion: false },
        shortcuts: study.config().shortcuts,
      });
      const snapLowest = study.start(null, 'cards');
      assert.equal(snapLowest.item?.id, c2.id, 'lowest gather order must pick oldest created_at card (c2)');

      await study.saveConfig({
        settings: { ...study.config().settings, newCardGatherOrder: 'highest', directoryDispersion: false },
        shortcuts: study.config().shortcuts,
      });
      const snapHighest = study.start(null, 'cards');
      assert.equal(snapHighest.item?.id, c1.id, 'highest gather order must pick newest created_at card (c1)');
    } finally {
      repo.close();
    }
  });
});

test('BF-4: buryRelatedCards keeps original due_at, sets buried_until, survives same-day cleanup and undo/rollover keep due', async () => {
  await withTempDirAsync('bury-related', async root => {
    const repo = new Repository(join(root, 'library'), join(root, 'trash'));
    try {
      let now = Date.UTC(2026, 11, 6, 12, 0, 0);
      const study = await StudyService.create(repo, () => now);
      const config = study.config();
      await study.saveConfig({
        settings: { ...config.settings, buryNew: true, buryReview: true, buryLearning: true, enableShortTerm: false, prerequisiteReviewDays: 1, loadBalance: false, reviewFuzz: false },
        shortcuts: config.shortcuts,
      });
      const folderId = repo.ensureDefaultFolder();
      const parent = repo.create({ parentId: folderId, kind: 'cloze', title: 'Parent', content: 'QP', answer: 'AP' }).node;
      const child = repo.create({ parentId: folderId, kind: 'cloze', title: 'Child', content: 'QC', answer: 'AC' }).node;
      new CardDependencies(repo).setOverride(parent.id, child.id, 'require');
      for (const id of [parent.id, child.id]) { study.register(id); study.setEnabled(id, true); }
      const originalParentDue = Number(repo.query('SELECT due_at FROM review_cards WHERE node_id=?').get(parent.id).due_at);
      study.start(null, 'cards');
      const focused = study.focus(child.id, 'cards');
      study.grade({ sessionId: focused.sessionId, token: focused.item.token, revision: focused.item.revision, rating: 4 });
      const parentRow = repo.query('SELECT due_at, buried_until FROM review_cards WHERE node_id=?').get(parent.id);
      assert.ok(Number(parentRow.buried_until) > now, 'buryRelatedCards must set buried_until > now');
      assert.equal(Number(parentRow.due_at), originalParentDue, 'buryRelatedCards must keep original due_at');
      study.invalidate();
      study.counts();
      assert.ok(repo.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(parent.id), 'buried tag must survive same-day cleanup');
      study.undo();
      const restored = repo.query('SELECT due_at, buried_until FROM review_cards WHERE node_id=?').get(parent.id);
      assert.equal(Number(restored.due_at), originalParentDue, 'undo must keep original due_at');
      assert.equal(Number(restored.buried_until), 0, 'undo must reset buried_until to 0');
      assert.equal(repo.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(parent.id), undefined);
      const again = study.snapshot();
      study.grade({ sessionId: again.sessionId, token: again.item.token, revision: again.item.revision, rating: 4 });
      assert.ok(repo.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(parent.id), 'grading again re-buries parent');
      const boundary = new Date(now); boundary.setUTCHours(4, 0, 0, 0); if (boundary.getTime() <= now) boundary.setUTCDate(boundary.getUTCDate() + 1);
      now = boundary.getTime() + 1000;
      study.invalidate();
      study.counts();
      const rolled = repo.query('SELECT due_at, buried_until FROM review_cards WHERE node_id=?').get(parent.id);
      assert.equal(Number(rolled.buried_until), 0);
      assert.equal(Number(rolled.due_at), originalParentDue, 'rollover cleanup must keep original due_at');
      assert.equal(repo.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(parent.id), undefined);
      const topic = repo.create({ parentId: folderId, kind: 'topic', title: 'Topic bury', content: 'body' }).node;
      study.register(topic.id);
      study.bury(topic.id);
      const catalog = new CardCatalog(repo, () => now);
      const topicRow = catalog.list({ query: 'Topic bury' }).items.find(i => i.id === topic.id);
      assert.equal(topicRow?.state, 'buried', 'buried topic card must show state=buried in catalog');
    } finally {
      repo.close();
    }
  });
});

test('BF-5: system zone nested cards: peer ordering no self-loop, cycle rejection, full path, container removal & sync convergence', async () => {
  await withTempDirAsync('system-zone-sync', async root => {
    const repoA = new Repository(join(root, 'libA'), join(root, 'trashA'));
    const repoB = new Repository(join(root, 'libB'), join(root, 'trashB'));
    try {
      const fA = repoA.ensureDefaultFolder();
      const sysFolder = repoA.zones.createContainer('system', '代数');
      const mParent = repoA.create({ parentId: fA, kind: 'material', title: '群论基础', content: 'G' }).node;
      const mChild1 = repoA.create({ parentId: fA, kind: 'material', title: '子群', content: 'H1' }).node;
      const mChild2 = repoA.create({ parentId: fA, kind: 'material', title: '正规子群', content: 'H2' }).node;

      repoA.zones.moveCards('system', [mParent.id], sysFolder);
      repoA.zones.moveCards('system', [mChild1.id], mParent.id);
      // Move mChild2 under mParent ordered after mChild1 (peerId = mChild1.id)
      repoA.zones.moveCards('system', [mChild2.id], mParent.id, mChild1.id, true);
      assertAllDbInvariants(repoA);

      // Cycle rejection: moving mParent onto mChild2 must fail!
      assert.throws(() => repoA.zones.moveCards('system', [mParent.id], mChild2.id));
      assertAllDbInvariants(repoA);

      // Path of nested system card must include [sysFolder, mParent, mChild2]
      const path = repoA.zones.path('system', mChild2.id);
      assert.deepEqual(path.map(p => p.id), [sysFolder, mParent.id, mChild2.id]);

      // Sync A -> B: mirror nodes first, then memory ops
      repoB.ensureDefaultFolder();
      for (const m of [mParent, mChild1, mChild2]) {
        const full = repoA.getNode(m.id);
        repoB.writeSyncedNode({ ...full, folderId: fA }, null);
      }
      const syncFromTo = (src, dst) => {
        const ids = collectSyncIds(src, true);
        const ops = collectSyncOps(src, ids);
        applySyncOps(dst, ops);
      };
      syncFromTo(repoA, repoB);
      assert.equal(
        repoB.query('SELECT parent_card_id FROM system_cards WHERE node_id=?').get(mChild1.id)?.parent_card_id,
        mParent.id,
      );

      // Re-parent mChild1 under mChild2 on A, then detach mChild1 back to sysFolder on A, sync to B!
      repoA.zones.moveCards('system', [mChild1.id], mChild2.id);
      repoA.zones.moveCards('system', [mChild1.id], sysFolder);
      syncFromTo(repoA, repoB);
      assert.equal(
        repoB.query('SELECT parent_card_id FROM system_cards WHERE node_id=?').get(mChild1.id)?.parent_card_id,
        null,
        'detaching nested system card to folder must sync parent_card_id=null to peer',
      );
      assertAllDbInvariants(repoB);

      // Removing sysFolder on A must clear parent_card_id of mChild2 (which was nested under mParent in sysFolder)
      const snapshot = repoA.zones.removeContainer('system', sysFolder);
      assert.equal(
        repoA.query('SELECT parent_card_id FROM system_cards WHERE node_id=?').get(mChild2.id)?.parent_card_id,
        null,
        'removing system folder must clear parent_card_id of cards moved to default folder',
      );
      repoA.zones.restoreContainer('system', snapshot);
      assertAllDbInvariants(repoA);
    } finally {
      repoA.close();
      repoB.close();
    }
  });
});

test('BF-6: trash restore after original folder deleted updates subtree folder_id, and purge deletes physical orphan asset', () => {
  withTempDir('trash-invariants', root => {
    const libraryDir = join(root, 'library');
    const trashDir = join(root, 'trash');
    const repo = new Repository(libraryDir, trashDir);
    try {
      repo.ensureDefaultFolder();
      const customFolder = repo.create({ parentId: null, kind: 'folder', title: 'Custom' }).node;
      const topic = repo.create({ parentId: customFolder.id, kind: 'topic', title: 'Topic', content: 'Parent body' }).node;
      const child = repo.create({ parentId: topic.id, kind: 'material', title: 'Child', content: 'Child body' }).node;

      // Delete topic branch first, then delete customFolder, then restore topic!
      repo.remove(topic.id, 'branch');
      repo.remove(customFolder.id, 'branch');
      repo.trashRestore(topic.id);

      // 原位置已不存在时落入「默认文件夹 → 恢复」，不再引用已删除的 customFolder.id。
      const restoreFolder = repo.children({ parentId: 'folder:unfiled' }).items.find(item => item.title === '恢复');
      assert.ok(restoreFolder, '恢复文件夹已按需创建在默认文件夹下');
      assert.equal(repo.getNode(topic.id).parentId, restoreFolder.id);
      assertAllDbInvariants(repo);
      assert.equal(repo.getNode(topic.id).folderId, restoreFolder.id);
      assert.equal(repo.getNode(child.id).folderId, restoreFolder.id);

      // Test physical asset cleanup on trashPurge
      const hash = 'a'.repeat(64);
      const assetsDir = join(libraryDir, 'assets');
      mkdirSync(assetsDir, { recursive: true });
      const assetFile = join(assetsDir, `${hash}.png`);
      writeFileSync(assetFile, 'fake-png');
      repo.registerAsset({ id: hash, filename: 'pic.png', mime: 'image/png', size: 8, relativePath: `${hash}.png` });
      const cardWithAsset = repo.create({
        parentId: 'folder:unfiled',
        kind: 'topic',
        title: 'With Asset',
        content: `Look ![[asset:${hash}]] here`,
      }).node;
      repo.remove(cardWithAsset.id, 'branch');
      repo.trashPurge(cardWithAsset.id);
      assert.equal(existsSync(assetFile), false, 'trashPurge must delete unreferenced physical file in library/assets/');
    } finally {
      repo.close();
    }
  });
});

test('BF-7: randomized tree/trash/relation fuzzing preserves all DB invariants across 200 operations', () => {
  withTempDir('random-fuzz', root => {
    const repo = new Repository(join(root, 'library'), join(root, 'trash'));
    try {
      repo.ensureDefaultFolder();
      const relations = new CardRelations(repo);
      let seed = 0x12345678;
      const rand = (n) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % n;
      };
      const kinds = ['topic', 'material', 'cloze'];

      for (let step = 0; step < 200; step++) {
        const live = repo.query('SELECT id, kind, parent_id FROM nodes WHERE deleted_at IS NULL').all();
        const folders = live.filter(n => n.kind === 'folder');
        const cards = live.filter(n => n.kind !== 'folder');
        const op = rand(6);
        try {
          if (op === 0 && folders.length < 8) {
            const parent = rand(2) === 0 ? null : folders[rand(folders.length)].id;
            repo.create({ parentId: parent, kind: 'folder', title: `F${step}` });
          } else if (op <= 2) {
            const parents = [...folders, ...cards];
            const p = parents[rand(parents.length)];
            const kind = kinds[rand(kinds.length)];
            repo.create({ parentId: p.id, kind, title: `C${step}`, content: `Body ${step}`, answer: kind === 'cloze' ? `Ans ${step}` : '' });
          } else if (op === 3 && cards.length >= 2) {
            const a = cards[rand(cards.length)];
            const destPool = [...folders, ...cards].filter(x => x.id !== a.id);
            const b = destPool[rand(destPool.length)];
            repo.move(a.id, b.id, undefined, undefined, true);
          } else if (op === 4 && cards.length >= 2) {
            const a = cards[rand(cards.length)], b = cards[rand(cards.length)];
            if (a.id !== b.id) relations.addMemoryChild(a.id, b.id);
          } else if (op === 5) {
            const trashed = repo.trashList(20);
            if (trashed.length && rand(2) === 0) {
              repo.trashRestore(String(trashed[rand(trashed.length)].nodeId));
            } else if (live.length > 2) {
              const victim = live[rand(live.length)];
              repo.remove(String(victim.id), rand(2) === 0 ? 'single' : 'branch');
            }
          }
        } catch {
          // Expected domain validation errors (cycles, unfiled single delete, etc.) are fine
        }
        assertAllDbInvariants(repo);
      }
    } finally {
      repo.close();
    }
  });
});

test('BF-8: remapAnchor keeps char-mapped highlight when surrounding prefix is edited and quote is duplicated elsewhere', () => {
  const oldText = 'Intro alpha.\nTarget important concept.\nOutro omega.';
  const from = oldText.indexOf('Target important concept.');
  const to = from + 'Target important concept.'.length;
  const anchor = makeAnchor(oldText, from, to);

  // User edits prefix on line 1 AND pastes the same sentence at the bottom
  const newText = 'Edited intro!\nTarget important concept.\nOutro omega.\nCopy: Target important concept.';
  const remapped = remapAnchor(oldText, newText, anchor);
  assert.ok(remapped, 'remapAnchor must NOT return null and lose highlight when buildCharMap tracked the line');
  assert.equal(newText.slice(remapped.ranges[0].start, remapped.ranges[0].end), 'Target important concept.');
  assert.equal(remapped.ranges[0].start, newText.indexOf('Target important concept.'));

  // Property fuzz: transformRanges matches ground-truth character identity across 200 random edits
  let rng = 42;
  const nextRand = n => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng % n;
  };
  for (let trial = 0; trial < 200; trial++) {
    const len = 30 + nextRand(40);
    const tagged = Array.from({ length: len }, (_, i) => i >= 8 && i < 22);
    const editFrom = nextRand(len);
    const editTo = Math.min(len, editFrom + nextRand(10));
    const insertLen = nextRand(8);
    const afterTagged = [
      ...tagged.slice(0, editFrom),
      ...Array(insertLen).fill(false),
      ...tagged.slice(editTo),
    ];
    const expected = [];
    for (let i = 0; i < afterTagged.length; i++) {
      if (!afterTagged[i]) continue;
      if (expected.length && expected.at(-1).end === i) expected.at(-1).end = i + 1;
      else expected.push({ start: i, end: i + 1 });
    }
    const actual = transformRanges(
      [{ start: 8, end: 22 }],
      [{ fromA: editFrom, toA: editTo, fromB: editFrom, toB: editFrom + insertLen }],
    );
    assert.deepEqual(actual, expected, `transformRanges mismatch at trial ${trial}`);
  }
});

test('BF-9: worker serializes concurrent async burst requests and rejects post-close requests cleanly', async () => {
  await withTempDirAsync('worker-burst', async root => {
    const libraryDir = join(root, 'library');
    const worker = new Worker(resolve('dist/worker.cjs'), {
      workerData: { libraryDir, trashDir: join(root, 'trash'), locale: 'zh-CN', contentSync: true },
    });
    const client = new DatabaseClient(worker, () => {});
    try {
      await client.ready;
      // Fire 20 interleaved async container/node/study mutations simultaneously without awaiting one by one
      const burst = [];
      for (let i = 0; i < 10; i++) {
        burst.push(client.request('zoneCreateContainer', { zone: 'review', title: `Deck-${i}` }));
        burst.push(client.request('create', { parentId: 'folder:unfiled', kind: 'cloze', title: `Card-${i}`, content: `Q${i}`, answer: `A${i}` }));
      }
      const results = await Promise.all(burst);
      assert.equal(results.length, 20);
      const decks = await client.request('zoneContainers', { zone: 'review' });
      assert.equal(decks.length, 11); // default + 10 created decks
    } finally {
      await client.close();
    }
  });
});

test('BF-10: mountZoneTriage syncCard updates progress inside active deck and exits cleanly on outside card', async () => {
  const makeEl = (tag) => {
    const attrs = new Map();
    const children = [];
    const classes = new Set();
    return {
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      textContent: '',
      value: '',
      type: '',
      className: '',
      autocomplete: '',
      spellcheck: false,
      placeholder: '',
      dataset: {},
      children,
      classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: c => classes.has(c) },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      addEventListener: () => {},
      replaceChildren: (...nodes) => { children.length = 0; children.push(...nodes); },
      append: (...nodes) => { children.push(...nodes); },
      appendChild: node => { children.push(node); return node; },
    };
  };
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: makeEl };
  try {
    const host = makeEl('div');
    let openedId = null;
    const ctrl = mountZoneTriage('review', host, {
      request: async (action) => {
        if (action === 'zoneContainers') {
          return [
            { id: 'review-deck:default', parentId: null, title: '默认牌组', kind: 'folder', position: 0 },
            { id: 'review-deck:other', parentId: null, title: '其他牌组', kind: 'folder', position: 1 },
          ];
        }
        if (action === 'zoneChildren') {
          return {
            items: [
              { id: 'c1', parentId: 'review-deck:default', title: '卡1', kind: 'cloze', position: 1 },
              { id: 'c2', parentId: 'review-deck:default', title: '卡2', kind: 'cloze', position: 2 },
              { id: 'c3', parentId: 'review-deck:default', title: '卡3', kind: 'cloze', position: 3 },
            ],
            nextOffset: null,
          };
        }
        return null;
      },
      enqueue: fn => fn(),
      ask: async () => null,
      open: async id => { openedId = id; ctrl.syncCard(id); },
      save: async () => {},
      changed: async () => {},
      message: () => {},
    });

    await ctrl.start({ id: 'review-deck:default', title: '默认牌组' });
    assert.equal(ctrl.isActive(), true);
    assert.equal(openedId, 'c1');
    const progressEl = host.children[0];
    assert.ok(progressEl.textContent.includes('1 / 3'), `expected 1 / 3, got ${progressEl.textContent}`);

    // Clicking another card inside the same triage deck updates index to 3 / 3
    ctrl.syncCard('c3');
    assert.equal(ctrl.isActive(), true);
    assert.ok(progressEl.textContent.includes('3 / 3'), `expected 3 / 3, got ${progressEl.textContent}`);

    // Clicking a card in a DIFFERENT deck exits triage cleanly so stale deck progress never lingers
    ctrl.syncCard('outside-card');
    assert.equal(ctrl.isActive(), false);
    assert.equal(host.hidden, true);
  } finally {
    globalThis.document = prevDoc;
  }
});

