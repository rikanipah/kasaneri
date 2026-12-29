const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const {
  openLibraryV48,
  StudyService,
  importMarkdownToSystem,
  importAnkiSource,
  writeStudyFiles,
  packDirectoryToZipStream,
} = require('../dist/storage-test.cjs');

test('体系树 Markdown 附件回读及 Anki 记忆、媒体独立导出', async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-formats-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const library = path.join(root, 'library');
  const db = (await openLibraryV48(library, path.join(root, 'backup'), Date.now())).repository;
  const weights = [
    0.213, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483,
    0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
  ];
  try {
    const input = path.join(root, 'input');
    fs.mkdirSync(path.join(input, 'Unit'), { recursive: true });
    fs.writeFileSync(path.join(input, 'Unit', 'Note.md'), 'Hello\n![[example.png]]');
    fs.writeFileSync(
      path.join(input, 'Unit', 'example.png'),
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvZAAAAAElFTkSuQmCC',
        'base64',
      ),
    );
    assert.equal(importMarkdownToSystem(db, input).media, 1);
    const text = db.query("SELECT content FROM nodes WHERE kind='material' AND title='Note'").get().content;
    const study = await StudyService.create(db);
    const parentId = db.create({ kind: 'folder', title: 'Deck' }).node.id;
    await study.hierarchyChanged();
    const card = db.create({ parentId, kind: 'cloze', title: 'Question' }).node;
    db.save({ id: card.id, revision: 0, content: text, answer: 'Answer' });
    study.register(card.id);
    study.setEnabled(card.id, true);
    study.invalidate();
    const { sessionId, item } = study.startDeck(parentId, 'cards');
    study.grade({ sessionId, token: item.token, revision: item.revision, rating: 3 });
    db.setSetting('studySettings', { ...db.getSetting('studySettings'), fsrsWeights: weights, desiredRetention: 0.91 });
  } finally {
    db.close();
  }
  const output = path.join(root, 'md');
  assert.deepEqual(writeStudyFiles(library, { directory: output, format: 'markdown', media: true, memory: false }), {
    cards: 1,
    media: 1,
  });
  const note = fs.readdirSync(output, { recursive: true }).find((file) => file.endsWith('Note.md'));
  assert.equal(path.basename(path.dirname(note)), 'Unit');
  const markdown = fs.readFileSync(path.join(output, note), 'utf8');
  assert.match(markdown, /Hello/);
  assert.doesNotMatch(markdown, /asset:|scheduledDays/);
  const mediaPath = markdown.match(/!\[\[([^\]]+)\]\]/)[1];
  assert.ok(fs.existsSync(path.resolve(output, path.dirname(note), mediaPath)));
  for (const memory of [true, false])
    for (const media of [true, false]) {
      const directory = path.join(root, String(memory) + String(media));
      const result = writeStudyFiles(library, { directory, format: 'anki', memory, media });
      assert.deepEqual(result, { cards: 1, media: Number(media) });
      const collection = new DatabaseSync(path.join(directory, 'collection.anki2'), { readOnly: true });
      try {
        assert.equal(collection.prepare('SELECT count(*) AS total FROM revlog').get().total, Number(memory));
        const row = collection.prepare('SELECT * FROM cards').get();
        assert.equal(row.reps, Number(memory));
        const config = JSON.parse(collection.prepare('SELECT dconf FROM col').get().dconf)[1];
        assert.deepEqual(config.fsrsParams6, memory ? weights : []);
        if (memory) assert.equal(config.desiredRetention, 0.91);
        if (!memory) assert.deepEqual([row.queue, row.type, row.ivl, row.data], [0, 0, 0, '{}']);
        assert.equal(fs.existsSync(path.join(directory, '0')), media);
        assert.equal(
          Object.keys(JSON.parse(fs.readFileSync(path.join(directory, 'media'), 'utf8'))).length,
          Number(media),
        );
      } finally {
        collection.close();
      }
      const file = directory + '.colpkg';
      await packDirectoryToZipStream(directory, file);
      if (media && memory) {
        const target = (await openLibraryV48(path.join(root, 'roundtrip'), path.join(root, 'backups'), Date.now()))
          .repository;
        try {
          const report = importAnkiSource(target, file, false);
          assert.deepEqual([report.cards, report.media, report.history], [1, 1, 1]);
          assert.equal(importMarkdownToSystem(target, output).cards, 1);
        } finally {
          target.close();
        }
      }
    }
});

test('集合包回读保留学习步、换日点、中文图片和历史，重开后再次导入新建一批卡片', async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-collection-roundtrip-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const open = async name => (await openLibraryV48(path.join(root, name), path.join(root, 'backup'))).repository;
  const source = await open('source');
  const settings = { dayStartHour: 9, enableShortTerm: true, learningSteps: ['1m', '10m'], reviewFuzz: false };
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvZAAAAAElFTkSuQmCC','base64');
  const read = db => db.query('SELECT stage,learning_step,due_at,reps FROM review_cards ORDER BY stage').all();
  let original;
  try {
    const input = path.join(root, 'input');
    fs.mkdirSync(input);
    fs.writeFileSync(path.join(input, '正文.md'), '图片\n![[共享.png]]');
    fs.writeFileSync(path.join(input, '共享.png'), png);
    importMarkdownToSystem(source, input);
    const text = source.query("SELECT content FROM nodes WHERE kind='material'").get().content;
    const now = Date.UTC(2026, 2, 5, 12);
    const study = await StudyService.create(source, () => now);
    const config = study.config();
    await study.saveConfig({ settings: { ...config.settings, ...settings }, shortcuts: config.shortcuts });
    for (const rating of [3, 4]) {
      const parentId = source.create({ kind: 'folder', title: '题组' + rating }).node.id;
      await study.hierarchyChanged();
      const id = source.create({ parentId, kind: 'cloze', title: '问题' + rating }).node.id;
      source.save({ id, revision: 0, content: text, answer: '答案' + rating });
      study.register(id);
      study.setEnabled(id, true);
      study.invalidate();
      const { sessionId, item } = study.startDeck(parentId, 'cards');
      study.grade({ sessionId, token: item.token, revision: item.revision, rating });
      study.stop('cards');
    }
    original = read(source);
    assert.deepEqual(original.map(r => [r.stage, r.learning_step]), [[1, 1], [2, 0]]);
    assert.equal(new Date(original[1].due_at).getUTCHours(), 9);
  } finally {
    source.close();
  }
  const directory = path.join(root, 'out');
  const file = directory + '.colpkg';
  writeStudyFiles(path.join(root, 'source'), { directory, format: 'anki', memory: true, media: true });
  await packDirectoryToZipStream(directory, file);
  const target = await open('target');
  try {
    target.setSetting('studySettings', settings);
    const report = importAnkiSource(target, file, false);
    assert.deepEqual([report.cards, report.media, report.history, report.missingMedia], [2, 1, 2, []]);
  } finally {
    target.close();
  }
  const again = await open('target');
  try {
    original[0].due_at = Math.floor(original[0].due_at / 1000) * 1000;
    assert.deepEqual(read(again), original);
    const asset = again.query('SELECT relative_path FROM assets').get();
    assert.deepEqual(fs.readFileSync(path.join(root, 'target', 'assets', asset.relative_path)), png);
    const firstStates = again
      .query('SELECT node_id, stage, learning_step, due_at, reps FROM review_cards ORDER BY node_id')
      .all();
    const repeat = importAnkiSource(again, file, true);
    assert.deepEqual([repeat.cards, repeat.skippedCards, repeat.history], [2, 0, 2]);
    const allStates = again
      .query('SELECT node_id, stage, learning_step, due_at, reps FROM review_cards ORDER BY node_id')
      .all();
    assert.equal(allStates.length, 4);
    assert.deepEqual(
      allStates.filter(row => firstStates.some(first => first.node_id === row.node_id)),
      firstStates,
    );
    const newStates = allStates.filter(row => !firstStates.some(first => first.node_id === row.node_id));
    assert.equal(newStates.length, 2);
    for (const row of newStates) assert.match(row.node_id, /^0000-[0-9a-f]{8}-[0-9a-f]{4}-7/);
    const shape = rows => rows.map(row => [row.stage, row.learning_step, row.due_at, row.reps]).sort();
    assert.deepEqual(shape(newStates), shape(firstStates));
    assert.deepEqual(shape(firstStates), shape(original));
  } finally {
    again.close();
  }
});
