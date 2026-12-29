const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {openLibraryV48,importAnkiExport,StudyService}=require('../dist/storage-test.cjs');
test('Anki 导入按原始评分验证连续性，保留秒精度并拒绝缺失或篡改的历史',async t=>{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-align-probe-'));
  const now = Date.UTC(2026, 5, 15, 12, 0, 0);
  const dayMs = 86400000;
  const openRepos = [];
  const openV48 = async (dir) => {
    const { repository } = await openLibraryV48(dir);
    repository.ensureDefaultFolder();
    openRepos.push(repository);
    return repository;
  };
  t.after(()=>{for(const repo of openRepos)repo.close();fs.rmSync(root,{recursive:true,force:true})});
      const ankiDir = path.join(root, 'anki-stats-probe');
      const bundle = path.join(ankiDir, 'export');
      const media = path.join(ankiDir, 'media');
      fs.mkdirSync(bundle, { recursive: true });
      fs.mkdirSync(media, { recursive: true });
      const baseNow = now;
      const c1ReviewAt = baseNow - 5 * dayMs + 456;
      const saveJson = (name, obj) => fs.writeFileSync(path.join(bundle, name), JSON.stringify(obj));
      saveJson('objects.json', {
        collectionCreatedAt: Math.floor((baseNow - 60 * dayMs) / 1000),
        profile: 'probe', today: 60, dayCutoff: Math.floor(baseNow / 1000) + 86400,
        decks: [{ id: 200, name: 'Anki统计测试牌组', conf: 1 }],
        deckConfigs: [{ id: 1, desiredRetention: 0.9, rev: { maxIvl: 36500 }, new: { delays: [1, 10] }, lapse: { delays: [10] }, fsrsParams6: [] }],
        models: [],
      });
      saveJson('manifest.json', { cards: 3, reviews: 4, mediaNames: [], reconstructedMemoryStates: 0 });
      const cid1 = baseNow - 40 * dayMs, cid2 = cid1 + 1, cid3 = cid1 + 2;
      const cardsJsonl = [
        {
          card: { id: cid1, nid: 101, mid: 1, did: 200, ord: 0, mod: Math.floor(baseNow / 1000), type: 2, queue: 2, due: 80, ivl: 25, reps: 2, lapses: 0, left: 0, data: JSON.stringify({ lrt: Math.floor(c1ReviewAt / 1000), s: 25, d: 4.5 }) },
          noteId: 101, modelId: 1, title: 'Anki成熟卡', question: 'Q1', answer: 'A1',
          memory: { stability: 25, difficulty: 4.5 }, fields: { Front: 'Q1', Back: 'A1' }, tags: [], rawQuestion: 'Q1', rawAnswer: 'A1',
        },
        {
          card: { id: cid2, nid: 102, mid: 1, did: 200, ord: 0, mod: Math.floor(baseNow / 1000), type: 2, queue: 2, due: 65, ivl: 5, reps: 2, lapses: 1, left: 0, data: JSON.stringify({ lrt: Math.floor((baseNow - 3600000) / 1000), s: 5, d: 6.2 }) },
          noteId: 102, modelId: 1, title: 'Anki今日复习卡', question: 'Q2', answer: 'A2',
          memory: { stability: 5, difficulty: 6.2 }, fields: { Front: 'Q2', Back: 'A2' }, tags: [], rawQuestion: 'Q2', rawAnswer: 'A2',
        },
        {
          card: { id: cid3, nid: 103, mid: 1, did: 200, ord: 0, mod: Math.floor(baseNow / 1000), type: 0, queue: 0, due: 1, ivl: 0, reps: 0, lapses: 0, left: 0, data: '{}' },
          noteId: 103, modelId: 1, title: 'Anki新卡', question: 'Q3', answer: 'A3',
          fields: { Front: 'Q3', Back: 'A3' }, tags: [], rawQuestion: 'Q3', rawAnswer: 'A3',
        },
      ];
      fs.writeFileSync(path.join(bundle, 'cards.jsonl'), cardsJsonl.map((x) => JSON.stringify(x)).join('\n') + '\n');
      const reviewsJsonl = [
        { id: baseNow - 30 * dayMs, cid: cid1, ease: 3, ivl: 5, lastIvl: -600, time: 4000, type: 0 },
        { id: c1ReviewAt, cid: cid1, ease: 3, ivl: 25, lastIvl: 5, time: 5200, type: 1 },
        { id: baseNow - 2 * dayMs, cid: cid2, ease: 1, ivl: -600, lastIvl: 4, time: 6000, type: 1 },
        { id: baseNow - 3600000, cid: cid2, ease: 3, ivl: 5, lastIvl: 2, time: 3800, type: 1 },
      ];
      fs.writeFileSync(path.join(bundle, 'reviews.jsonl'), reviewsJsonl.map((x) => JSON.stringify(x)).join('\n') + '\n');

      const ankiRepo = await openV48(path.join(ankiDir, 'lib'));
      const impReport = importAnkiExport(ankiRepo, bundle, media);
      const ankiStudy = await StudyService.create(ankiRepo, () => baseNow);
      const deckId = 'review-deck:anki:810200';
      const importedNodes = ankiRepo.query("SELECT id, title FROM nodes WHERE kind='cloze'").all();
      const firstCardId = importedNodes.find((r) => r.title === 'Anki成熟卡')?.id || importedNodes[0]?.id;
      const revLogCnt = ankiRepo.query('SELECT count(*) n FROM hist.review_log').get().n;
      const ankiLogCnt = ankiRepo.query('SELECT count(*) n FROM hist.anki_review_log').get().n;
      const revLogSample = ankiRepo.query('SELECT before_stage, algorithm_version, before_state, after_state, details FROM hist.review_log LIMIT 4').all();
      const stats = ankiStudy.statistics({ folderId: deckId, span: 'all' });
      const card1Info = firstCardId ? ankiStudy.cardInfo({ id: firstCardId, horizon: 30 }) : null;

  assert.equal(card1Info.totalSeconds,9.2);
  assert.equal(card1Info.memoryGap,null);
  assert.deepEqual(revLogSample.map(r=>r.before_stage).sort(),[1,2,2,2]);
  assert.equal(ankiStudy.rescheduleCards(deckId),2);
  const gap=()=>{ankiStudy.invalidate();return ankiStudy.cardInfo({id:firstCardId}).memoryGap};
  ankiRepo.query("UPDATE anki_review_log SET raw='{}' WHERE node_id=? AND reviewed_at=?").run(firstCardId,c1ReviewAt);
  assert.equal(gap(),'history-gap');
  const other=importedNodes.find(r=>r.title==='Anki今日复习卡').id;
  ankiRepo.query('DELETE FROM anki_review_log WHERE node_id=? AND reviewed_at=?').run(other,baseNow-2*dayMs);
  ankiStudy.invalidate();
  assert.equal(ankiStudy.cardInfo({id:other}).memoryGap,'history-gap');
  assert.equal(ankiStudy.rescheduleCards(deckId),0);
});
