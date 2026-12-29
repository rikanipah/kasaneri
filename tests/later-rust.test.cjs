/** 回归测试：正式稍后阈值判定与文件夹逐项继承统一由共享 Rust `laterTrigger` 提供。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { buildSync } = require('esbuild');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

const bundled = (() => {
  const code = buildSync({
    stdin: {
      contents: [
        "export { applyLaterRule } from './src/study/later';",
        "export { callRustDomain, isRustCoreLoaded } from './src/core/rust-core';",
        "export { resolveLaterRule } from './src/settings';",
      ].join('\n'),
      resolveDir: resolve(__dirname, '..'),
      loader: 'ts',
    },
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
    external: ['electron', 'sharp'],
    loader: { '.md': 'text' },
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  return mod.exports;
})();
const { applyLaterRule, callRustDomain, isRustCoreLoaded, resolveLaterRule } = bundled;

function trigger(settings, id, parent, laterCount) {
  return callRustDomain('laterTrigger', {
    settings: {
      laterThreshold: settings.laterThreshold,
      laterAction: settings.laterAction,
      laterFolders: settings.laterFolders,
    },
    id,
    parent,
    laterCount,
  });
}

test('laterTrigger 与 TS 继承判定逐例一致（默认、奇数半阈值、覆盖、关闭）', () => {
  assert.equal(isRustCoreLoaded(), true);
  const settings = {
    laterThreshold: 8,
    laterAction: 'hold',
    laterFolders: {
      root: { threshold: 3 },
      child: { action: 'tag' },
      off: { threshold: 0 },
    },
  };
  const parent = { leaf: 'child', child: 'root', root: null };
  const tsParent = k => parent[k] ?? null;
  for (const id of ['leaf', 'child', 'root', 'other']) {
    for (const count of [0, 1, 2, 3, 4, 5, 7, 8, 11, 12, 16]) {
      const want = resolveLaterRule(settings, id, tsParent);
      const expected = want.threshold > 0
        && count >= want.threshold
        && (count - want.threshold) % Math.ceil(want.threshold / 2) === 0;
      assert.deepEqual(trigger(settings, id, parent, count), {
        threshold: want.threshold,
        action: want.action,
        triggered: expected,
      }, `${id} count=${count}`);
    }
  }
  const off = { leaf: 'off' };
  assert.deepEqual(trigger(settings, 'leaf', off, 1), { threshold: 0, action: 'hold', triggered: false });
  const odd = { laterThreshold: 5, laterAction: 'tag', laterFolders: {} };
  for (const count of [4, 5, 6, 7, 8, 10]) {
    const expected = count >= 5 && (count - 5) % 3 === 0;
    assert.deepEqual(trigger(odd, 'x', {}, count), { threshold: 5, action: 'tag', triggered: expected });
  }
});

test('applyLaterRule 经 Rust 判定写标签与留存，按文件夹继承并支持关闭', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-later-rust-'));
  let now = Date.now() - 50_000;
  let db;
  t.after(() => {
    db?.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  ({ repository: db } = await openLibraryV48(join(dir, 'a'), join(dir, 'backup'), now));
  const s = await StudyService.create(db, () => now);
  const root = db.create({ kind: 'folder', title: 'R' }).node.id;
  const child = db.create({ kind: 'folder', title: 'C', parentId: root }).node.id;
  await s.hierarchyChanged();
  const id = db.create({ kind: 'topic', parentId: child, title: 'Card', content: 'Text' }).node.id;
  s.register(id);
  const save = async patch => {
    const c = s.config();
    await s.saveConfig({ ...c, settings: { ...c.settings, ...patch } });
  };
  const grade = (action = 'later') => {
    now += 1000;
    return s.gradeTreeReading({ id, action });
  };
  const tags = () => db.nodes.cardTags(id).sort();

  await save({ laterFolders: { [root]: { threshold: 3 }, [child]: { action: 'tag' } } });
  grade(); grade();
  assert.deepEqual(tags(), []);
  grade();
  assert.deepEqual(tags(), ['later']);
  assert.equal(db.reading.laterCount(id), 3);
  grade(); grade();
  assert.deepEqual(tags(), ['later']);
  grade();
  assert.deepEqual(tags(), ['later']);

  await save({ laterFolders: { [root]: { threshold: 3 }, [child]: { action: 'hold' } } });
  grade();
  assert.deepEqual(tags(), ['hold', 'later']);
  assert.equal(db.reading.laterCount(id), 7);
  s.setHold(id, false);
  assert.deepEqual(tags(), ['later']);

  await save({ laterThreshold: 8, laterAction: 'hold', laterFolders: {} });
  grade();
  assert.deepEqual(tags(), ['hold', 'later']);
  assert.equal(db.reading.laterCount(id), 8);
  s.setHold(id, false);
  for (let n = 8; n < 11; n++) grade();
  assert.deepEqual(tags(), ['later']);
  grade();
  assert.equal(db.reading.laterCount(id), 12);
  assert.deepEqual(tags(), ['hold', 'later']);
  s.setHold(id, false);

  await save({ laterThreshold: 0, laterFolders: {} });
  grade();
  assert.equal(db.reading.laterCount(id), 13);
  assert.deepEqual(tags(), ['later']);

  // 直接调用 applyLaterRule 的幂等边界：关闭阈值不写任何标签
  const before = JSON.stringify(db.query('SELECT * FROM node_tags WHERE node_id=?').all(id));
  applyLaterRule(db, s.config().settings, id, now);
  assert.equal(JSON.stringify(db.query('SELECT * FROM node_tags WHERE node_id=?').all(id)), before);
});
