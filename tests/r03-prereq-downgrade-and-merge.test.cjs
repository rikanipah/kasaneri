const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const { join, resolve } = require('node:path');
const esbuild = require('esbuild');
const { Repository, StudyService, CardRelations, importAsset } = require('../dist/storage-test.cjs');

const ROOT = resolve(__dirname, '..');

function loadTsModule(relPath) {
  const result = esbuild.buildSync({
    entryPoints: [join(ROOT, relPath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['node:*'],
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', result.outputFiles[0].text);
  fn(require, mod, mod.exports, join(ROOT, relPath), ROOT);
  return mod.exports;
}

const { STUDY_HANDLERS } = loadTsModule('src/worker/handlers/study.ts');

async function createEnv() {
  const dir = mkdtempSync(join(os.tmpdir(), 'kn-r03-full-'));
  const repo = new Repository(join(dir, 'test.db'));
  let now = Date.UTC(2026, 11, 15, 2, 0, 0);
  const study = await StudyService.create(repo, () => now);
  const relations = new CardRelations(repo);
  const folder = repo.create({ kind: 'folder', title: 'R03 Folder', parentId: null }).node;
  const ctx = {
    repository: repo,
    study,
    directory: { invalidate() {} },
  };
  return {
    dir,
    repo,
    study,
    relations,
    folder,
    ctx,
    cleanup() {
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function relatedRow(repo, id1, id2) {
  const [a, b] = [id1, id2].sort();
  return repo
    .query("SELECT parent_id,child_id,source_id,anchor,related_role FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'")
    .get(a, b);
}

function prereqRow(repo, prerequisiteId, dependentId) {
  return repo
    .query("SELECT prerequisite_id,dependent_id,mode,origin,dependent_anchor,prerequisite_anchor FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=? AND mode='require'")
    .get(prerequisiteId, dependentId);
}

test('R03-1: cloze as prerequisite child -> topic & material downgrades to same-direction related, unlocks parent, and undo restores all', async () => {
  for (const targetKind of ['topic', 'material']) {
    const env = await createEnv();
    try {
      const parent = env.repo.create({
        kind: 'cloze',
        title: 'ParentCloze',
        parentId: env.folder.id,
        content: 'Parent Q',
        answer: 'Parent A',
      }).node;
      const child = env.repo.create({
        kind: 'cloze',
        title: 'ChildCloze',
        parentId: env.folder.id,
        content: 'Child Q',
        answer: 'Child A',
      }).node;
      env.study.setEnabled(parent.id, true);
      env.study.setEnabled(child.id, true);
      env.study.setPrerequisite({ id: parent.id, prerequisiteId: child.id, mode: 'require' });

      assert.equal(env.study.prerequisites(parent.id).blocked, true);
      assert.equal(relatedRow(env.repo, parent.id, child.id), undefined);

      const changed = STUDY_HANDLERS.changeKind(env.ctx, { id: child.id, kind: targetKind }, { id: child.id, kind: targetKind });
      assert.equal(changed.kind, targetKind);
      assert.equal(changed.content, 'Child Q\n\n---\n\nChild A');
      assert.equal(changed.answer, '');
      assert.ok(changed.kindChangeUndo, 'must return kindChangeUndo snapshot');

      // Prerequisite removed & parent unlocked
      assert.equal(prereqRow(env.repo, child.id, parent.id), undefined);
      assert.equal(env.study.prerequisites(parent.id).blocked, false);

      // Same-direction related edge created (parent sees child as 'child')
      const [a] = [parent.id, child.id].sort();
      const rel = relatedRow(env.repo, parent.id, child.id);
      assert.ok(rel, 'related edge must exist');
      assert.equal(rel.related_role, parent.id === a ? 'child' : 'parent');
      const parentTree = env.relations.tree(parent.id, 'related');
      assert.equal(parentTree.rows.find(r => r.id === child.id)?.relatedRole, 'child');
      const childTree = env.relations.tree(child.id, 'related');
      assert.equal(childTree.rows.find(r => r.id === parent.id)?.relatedRole, 'parent');

      // Undo restores cloze, separate content/answer, review enabled, prerequisite & parent lock, and removes temp related edge
      const undone = STUDY_HANDLERS.undoChangeKind(env.ctx, changed.kindChangeUndo, changed.kindChangeUndo);
      assert.equal(undone.kind, 'cloze');
      assert.equal(undone.content, 'Child Q');
      assert.equal(undone.answer, 'Child A');
      assert.equal(env.study.nodeState(child.id).reviewEnabled, true);
      assert.ok(prereqRow(env.repo, child.id, parent.id), 'prerequisite must be restored');
      assert.equal(env.study.prerequisites(parent.id).blocked, true, 'parent lock must be restored');
      assert.equal(relatedRow(env.repo, parent.id, child.id), undefined, 'temporary related edge must be removed on undo');
    } finally {
      env.cleanup();
    }
  }
});

test('R03-2: cloze as prerequisite parent -> topic & material downgrades to same-direction related, preserves preexisting related edge on undo', async () => {
  for (const targetKind of ['topic', 'material']) {
    const env = await createEnv();
    try {
      const parent = env.repo.create({
        kind: 'cloze',
        title: 'ParentCloze',
        parentId: env.folder.id,
        content: 'Parent Q',
        answer: 'Parent A',
      }).node;
      const child = env.repo.create({
        kind: 'cloze',
        title: 'ChildCloze',
        parentId: env.folder.id,
        content: 'Child Q',
        answer: 'Child A',
      }).node;
      env.study.setEnabled(parent.id, true);
      env.study.setEnabled(child.id, true);

      // Pre-existing related edge before conversion
      env.relations.addRelated(parent.id, child.id, 'child');
      const beforeRel = relatedRow(env.repo, parent.id, child.id);
      assert.ok(beforeRel);

      env.study.setPrerequisite({ id: parent.id, prerequisiteId: child.id, mode: 'require' });
      assert.equal(env.study.prerequisites(parent.id).blocked, true);

      const changed = STUDY_HANDLERS.changeKind(env.ctx, { id: parent.id, kind: targetKind }, { id: parent.id, kind: targetKind });
      assert.equal(changed.kind, targetKind);
      assert.equal(prereqRow(env.repo, child.id, parent.id), undefined);
      assert.equal(env.study.prerequisites(parent.id).blocked, false);
      const afterRel = relatedRow(env.repo, parent.id, child.id);
      assert.deepEqual(afterRel, beforeRel, 'preexisting related edge must remain idempotent');

      // Undo must restore prerequisite AND preserve preexisting related edge
      STUDY_HANDLERS.undoChangeKind(env.ctx, changed.kindChangeUndo, changed.kindChangeUndo);
      assert.ok(prereqRow(env.repo, child.id, parent.id));
      assert.equal(env.study.prerequisites(parent.id).blocked, true);
      const afterUndoRel = relatedRow(env.repo, parent.id, child.id);
      assert.deepEqual(afterUndoRel, beforeRel, 'preexisting related edge must be preserved on undo');
    } finally {
      env.cleanup();
    }
  }
});

test('R03-3: cloze with image attachments, duplicate text in front/back, and answer extract anchor -> topic & material, plus atomic undo and conflict guard', async () => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+X2QAAAAASUVORK5CYII=',
    'base64',
  );
  for (const targetKind of ['topic', 'material']) {
    const env = await createEnv();
    try {
      const frontFile = join(env.dir, 'front.png');
      const backFile = join(env.dir, 'back.png');
      writeFileSync(frontFile, pngBytes);
      writeFileSync(backFile, pngBytes);
      const assetFront = importAsset(env.repo, frontFile);
      const assetBack = importAsset(env.repo, backFile);
      const frontText = 'Shared phrase front ';
      const backText = 'Shared phrase answer ';
      const card = env.repo.create({
        kind: 'cloze',
        title: 'RichCloze',
        parentId: env.folder.id,
        content: frontText,
        answer: backText,
      }).node;
      const saved = env.repo.save({
        id: card.id,
        revision: card.revision,
        content: frontText + '\ufffc',
        answer: backText + '\ufffc',
        documents: {
          content: {
            text: frontText + '\ufffc',
            objects: [{ at: frontText.length, embed: { assetId: assetFront.id, display: 'front.png', boxes: [], mask: null } }],
          },
          answer: {
            text: backText + '\ufffc',
            objects: [{ at: backText.length, embed: { assetId: assetBack.id, display: 'back.png', boxes: [], mask: null } }],
          },
        },
      });
      const richBefore = env.repo.getNode(card.id);
      const extract = env.repo.create({
        kind: 'material',
        title: 'AnswerExtract',
        parentId: card.id,
        sourceId: card.id,
        revision: saved.revision,
        section: 'answer',
        from: 0,
        to: 'Shared phrase'.length,
      }).node;
      assert.equal(extract.anchor.section, 'answer');
      const beforeExtractAnchor = structuredClone(extract.anchor);
      const key = 'cardReadingPoints:' + card.id;
      const marks = [
        { id: 'q', section: 'question', name: 'Front', ranges: [{start:0,end:6}] },
        { id: 'a', section: 'answer', name: 'Back', ranges: [{start:0,end:6},{start:backText.length,end:backText.length+1}] },
      ];
      env.repo.setSetting(key,{points:marks});

      const changed = STUDY_HANDLERS.changeKind(env.ctx, { id: card.id, kind: targetKind }, { id: card.id, kind: targetKind });
      const separator = '\n\n---\n\n';
      assert.equal(changed.kind, targetKind);
      assert.equal(changed.content, richBefore.content + separator + richBefore.answer);
      assert.equal(changed.answer, '');
      assert.equal(changed.documents.content.objects.length, 2);
      assert.equal(changed.documents.content.objects[0].at, frontText.length);
      assert.equal(changed.documents.content.objects[1].at, (frontText + '\ufffc').length + separator.length + backText.length);
      assert.equal(changed.documents.answer.objects.length, 0);

      const migratedExtract = env.repo.getNode(extract.id);
      assert.equal(migratedExtract.anchor.section, 'question');
      assert.equal(migratedExtract.anchor.quote, 'Shared phrase');
      assert.equal(migratedExtract.anchor.ranges[0].start, richBefore.content.length + separator.length);

      // Undo restores everything exactly
      const offset = frontText.length+1+separator.length;
      const merged = env.repo.getSetting(key);
      assert.deepEqual(merged.points, [marks[0],{...marks[1], section:'question',
        ranges:marks[1].ranges.map(r=>({start:r.start+offset,end:r.end+offset}))}]);
      env.repo.setSetting(key,{points:[marks[0]]});
      assert.throws(()=>STUDY_HANDLERS.undoChangeKind(env.ctx, changed.kindChangeUndo, changed.kindChangeUndo));
      assert.equal(env.repo.getNode(card.id).kind,targetKind);
      env.repo.setSetting(key,merged);
      const undone = STUDY_HANDLERS.undoChangeKind(env.ctx, changed.kindChangeUndo, changed.kindChangeUndo);
      assert.deepEqual(env.repo.getSetting(key),{points:marks});
      assert.equal(undone.kind, 'cloze');
      assert.equal(undone.content, richBefore.content);
      assert.equal(undone.answer, richBefore.answer);
      assert.equal(undone.documents.content.objects.length, 1);
      assert.equal(undone.documents.answer.objects.length, 1);
      assert.equal(undone.documents.answer.objects[0].at, backText.length);
      const restoredExtract = env.repo.getNode(extract.id);
      assert.deepEqual(restoredExtract.anchor, beforeExtractAnchor);

      // Conflict guard: editing card after conversion blocks undo
      const changed2 = STUDY_HANDLERS.changeKind(env.ctx, { id: card.id, kind: targetKind }, { id: card.id, kind: targetKind });
      env.repo.save({
        id: card.id,
        revision: changed2.revision,
        content: changed2.content + ' edited',
        answer: '',
      });
      assert.throws(() => {
        STUDY_HANDLERS.undoChangeKind(env.ctx, changed2.kindChangeUndo, changed2.kindChangeUndo);
      }, /无法撤销这次转换/);
    } finally {
      env.cleanup();
    }
  }
});

test('R03-4: manual conversion back to cloze does NOT split merged content, does NOT auto-enroll review, and does NOT restore downgraded prerequisites', async () => {
  const env = await createEnv();
  try {
    const parent = env.repo.create({
      kind: 'cloze',
      title: 'ParentCloze',
      parentId: env.folder.id,
      content: 'Parent Front',
      answer: 'Parent Back',
    }).node;
    const child = env.repo.create({
      kind: 'cloze',
      title: 'ChildCloze',
      parentId: env.folder.id,
      content: 'Child Front',
      answer: 'Child Back',
    }).node;
    env.study.setEnabled(parent.id, true);
    env.study.setEnabled(child.id, true);
    env.study.setPrerequisite({ id: parent.id, prerequisiteId: child.id, mode: 'require' });

    const converted = STUDY_HANDLERS.changeKind(env.ctx, { id: child.id, kind: 'topic' }, { id: child.id, kind: 'topic' });
    assert.equal(converted.content, 'Child Front\n\n---\n\nChild Back');
    assert.equal(converted.answer, '');
    assert.equal(prereqRow(env.repo, child.id, parent.id), undefined);
    assert.ok(relatedRow(env.repo, parent.id, child.id));

    // User manually converts back to cloze (NOT undo)
    const manualBack = STUDY_HANDLERS.changeKind(env.ctx, { id: child.id, kind: 'cloze' }, { id: child.id, kind: 'cloze' });
    assert.equal(manualBack.kind, 'cloze');
    assert.equal(manualBack.content, 'Child Front\n\n---\n\nChild Back', 'must not auto-split merged content');
    assert.equal(manualBack.answer, '', 'answer must remain empty');
    assert.equal(env.study.nodeState(child.id).reviewEnabled, false, 'must not auto-enroll into review');
    assert.equal(prereqRow(env.repo, child.id, parent.id), undefined, 'must not restore downgraded prerequisite');
    assert.ok(relatedRow(env.repo, parent.id, child.id), 'downgraded related edge stays intact');
  } finally {
    env.cleanup();
  }
});
