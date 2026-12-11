const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { Repository } = require('../dist/storage-test.cjs');

test('P1 FTS5 trigram：中日文句中词（3+字/2字/1字）与答案区检索命中、改删同步更新且无废弃 nodes_fts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kasaneri-p1-'));
  const repo = new Repository(dir);
  try {
    assert.equal(
      repo.query("SELECT 1 FROM fts.sqlite_master WHERE type='table' AND name='nodes_substrings'").get() ? 1 : 0,
      1,
      '开库即应存在 nodes_substrings trigram 表',
    );
    assert.equal(
      repo.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_fts'").get() ?? null,
      null,
      '废弃的 nodes_fts 应已清理',
    );

    const folder = repo.create({ kind: 'folder', parentId: null, title: '热力学' }).node;
    const card = repo.create({
      kind: 'cloze',
      parentId: folder.id,
      title: '相变判据',
      content: '先假设水全部为气态，算出水蒸气的分压再与纯水的饱和蒸气压比较。',
      answer: '当分压超过平衡蒸气压时发生凝结，日本語では飽和蒸気圧と呼ぶ。',
    }).node;

    assert.ok(repo.search('饱和蒸气压').some(row => row.id === card.id), '3+字中文句中词应命中');
    assert.ok(repo.search('飽和蒸気圧').some(row => row.id === card.id), '3+字日文答案句中词应命中');
    assert.ok(repo.search('凝结').some(row => row.id === card.id), '2字中文短词应命中');
    assert.ok(repo.search('圧').some(row => row.id === card.id), '1字日文短词应命中');

    const latest = repo.getNode(card.id);
    repo.save({
      id: card.id,
      revision: latest.revision,
      content: '已改写正文，不再包含旧词。',
      answer: '已改写答案。',
    });
    assert.equal(repo.search('饱和蒸气压').length, 0, '改写正文后旧词不应再命中');
    assert.equal(repo.search('飽和蒸気圧').length, 0, '改写答案后旧词不应再命中');
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
