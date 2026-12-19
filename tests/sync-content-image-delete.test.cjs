const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync, writeFileSync, unlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, ContentJournal, makeContentVersion, importAsset } = require('../dist/storage-test.cjs');

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-image-deletion-'));
  const db = new Repository(join(root, 'library'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, 'figure.png');
  writeFileSync(file, png);
  const asset = importAsset(db, file);
  const path = join(db.dataDir, 'assets', asset.relativePath);
  const parentId = db.create({ kind: 'folder', title: '图例' }).node.id;
  const mark = '![[asset:' + asset.id + ']]';
  const { id } = db.create({
    kind: 'cloze',
    title: '原题',
    parentId,
    content: '问题 ' + mark,
    answer: mark + ' 答案',
  }).node;
  const journal = new ContentJournal(db);
  const original = journal.captureDirty().find(row => row.nodeId === id);
  const deletion = makeContentVersion(id, [original.id], null, Date.now());
  return { db, path, mark, id, journal, original, deletion };
}

for (const restore of [false, true]) {
  for (const mode of ['missing', 'corrupt']) {
    test('原图' + mode + ' 时保留' + (restore ? '回收站归档' : '当前卡') + '，修复后同一请求可重试', t => {
      const { path, db, id, journal, deletion, original } = fixture(t);
      if (restore) assert.equal(journal.receiveDeletion(deletion, false).receipt.status, 'applied');
      const bad = Buffer.from(png);
      bad[22] ^= 1;
      if (mode === 'missing') unlinkSync(path);
      else writeFileSync(path, bad);
      for (let i = 0; i < 2; i++) {
        const { receipt, changed } = journal.receiveDeletion(deletion, restore);
        assert.equal(receipt.status, 'pending');
        assert.equal(receipt.headId, null);
        assert.equal(changed, false);
        assert.equal(Boolean(db.getNode(id)), !restore);
        assert.deepEqual(
          journal.inspect(id).heads.map(h => h.id),
          [restore ? deletion.id : original.id],
        );
      }
      writeFileSync(path, png);
      const expected = restore ? makeContentVersion(id, [deletion.id], original.value) : deletion;
      for (let i = 0; i < 2; i++) {
        const { receipt } = journal.receiveDeletion(deletion, restore);
        assert.equal(receipt.status, 'applied');
        assert.equal(receipt.headId, expected.id);
        assert.equal(Boolean(db.getNode(id)), restore);
      }
    });
  }
}
for (const keep of [false, true]) {
  for (const mode of [
    'same',
    'width',
    'mask',
    'cross',
    'repeat',
    'literal',
    'indented',
    'carriage',
    'rename',
    'move',
    'priority',
    'change-back',
  ]) {
    test('同图编辑分叉 ' + mode + ' 桌面选' + (keep ? '编辑' : '删除') + ' 后核对完整历史', t => {
      const { id, mark, journal, original, deletion } = fixture(t);
      const value = original.value;
      const changes = {
        same: { content: '修改题面 ' + mark, answer: '答案修订 ' + mark },
        width: { content: mark.replace(']]', '|140]]') },
        mask: { content: 'ir-mask ' + mark },
        cross: { content: '问题', answer: '答案 ' + mark + mark },
        repeat: { content: mark + mark },
        literal: { content: '`' + mark + '`' },
        indented: { content: '  ~~~\n' + mark + '\n  ~~~' },
        carriage: { content: '说明\r~~~\r' + mark + '\r~~~' },
        rename: { answer: mark.replace(']]', '|ir-name=fig.png]]') },
        move: { position: value.position + 1 },
        priority: { priority: value.priority === 2 ? 3 : 2 },
        'change-back': { content: '暂时去掉' },
      };
      const first = makeContentVersion(id, [original.id], { ...value, ...changes[mode], title: '初改' });
      const edits = [first];
      if (mode === 'change-back' || mode === 'same') {
        const parent = mode === 'same' ? first.value : value;
        edits.push(makeContentVersion(id, [first.id], { ...parent, title: '最终' }));
      }
      const last = edits.at(-1);
      journal.receive([deletion, ...edits]);
      assert.equal(journal.receiveDeletion(deletion, false).receipt.status, 'conflict');
      const chosen = journal.choose(id, [deletion.id, last.id], keep ? last.id : deletion.id);
      assert.equal(journal.apply(id).status, 'applied');
      const { receipt, editMirrorId } = journal.receiveDeletion(deletion, false);
      assert.equal(receipt.status, mode === 'same' ? 'applied' : 'conflict');
      assert.equal(receipt.headId, mode === 'same' ? chosen.id : null);
      assert.equal(editMirrorId, undefined);
      assert.deepEqual(
        journal.inspect(id).heads.map(h => h.id),
        [chosen.id],
      );
    });
  }
}

for (const keep of [true, false]) {
  for (const local of [true, false]) {
    test('单次同图编辑裁决区分本机与外来副本 ' + JSON.stringify({ keep, local }), t => {
      const { id, journal, original, deletion } = fixture(t);
      const edit = makeContentVersion(id, [original.id], { ...original.value, title: '人工编辑' });
      const heads = [edit.id, deletion.id];
      const merged = makeContentVersion(id, heads, keep ? edit.value : null);
      journal.receive([edit, deletion]);
      if (local) {
        assert.equal(journal.choose(id, heads, keep ? edit.id : deletion.id).id, merged.id);
      } else {
        journal.receive([merged]);
      }
      assert.equal(journal.apply(id).status, 'applied');
      for (let i = 0; i < 2; i++) {
        const { receipt, editMirrorId } = journal.receiveDeletion(deletion, false);
        assert.equal(receipt.status, local ? 'applied' : 'conflict');
        assert.equal(receipt.headId, local ? merged.id : null);
        assert.equal(editMirrorId, local ? undefined : merged.id);
      }
    });
  }
}
