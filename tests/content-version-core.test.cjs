const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const mod = { exports: {} };
const result = buildSync({
  stdin: {
    contents: `
 export { contentVersionFromCore, contentVersionCandidatesFromCore, inspectVersionGraphFromCore } from './src/sync/content-sync/content-version-core';
 export { makeContentVersion, contentVersionCandidates, inspectVersionGraph, validateContentVersion } from './src/sync/content-sync/content-versions';
`,
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  loader: { '.md': 'text' },
});
new Function('module', 'require', result.outputFiles[0].text)(mod, require);
const { contentVersionFromCore, contentVersionCandidatesFromCore, inspectVersionGraphFromCore, makeContentVersion, contentVersionCandidates, inspectVersionGraph, validateContentVersion } = mod.exports;

const base = {
  kind: 'material', parentId: null, sourceId: 'node-source', title: '摘录', content: '正文',
  answer: '', position: 1, priority: null, anchor: null,
};
const hex = ch => ch.repeat(64);

test('内容版本 Rust 结果与 TS 旧实现一致', () => {
  const parents = [hex('b'), hex('a'), hex('b')];
  const value = {
    ...base, parentId: '10', sourceId: '10', priority: 3, priorityScale: 'ascending-v1',
    anchor: { quote: '甲乙', prefix: '前', suffix: '后', start: 3, section: 'question', highlight: 'extract', ranges: [{ start: 0, end: 1 }], stamp: '2:abc' },
  };
  const rust = contentVersionFromCore('20', parents, value, 1700000000000);
  const ts = makeContentVersion('20', parents, value, 1700000000000);
  assert.deepEqual(rust, ts);
  assert.deepEqual(contentVersionCandidatesFromCore('20', parents, value), contentVersionCandidates('20', parents, value));
});

test('删除版本与版本图判断与 TS 一致', () => {
  assert.deepEqual(contentVersionFromCore('n1', [], null), makeContentVersion('n1', [], null));
  const rows = [
    { id: hex('a'), nodeId: 'n1', parents: [] },
    { id: hex('b'), nodeId: 'n1', parents: [hex('a')] },
    { id: hex('c'), nodeId: 'n1', parents: [hex('d')] },
  ];
  assert.deepEqual(inspectVersionGraphFromCore('n1', rows), inspectVersionGraph('n1', rows));
  assert.throws(() => inspectVersionGraph('n1', [{ id: hex('a'), nodeId: 'n2', parents: [] }]), /校验值/);
});

test('createdAt 省略、父链去重排序与 ranges/stamp 与旧行为一致', () => {
  const parents = [hex('b'), hex('a'), hex('b')];
  const anchor = { quote: '甲乙', prefix: '前', suffix: '后', start: 3, section: 'question', highlight: 'extract' };
  const plain = makeContentVersion('20', parents, { ...base, anchor });
  assert.deepEqual(plain.parents, [hex('a'), hex('b')]);
  assert.equal('createdAt' in plain, false);
  assert.deepEqual(plain, contentVersionFromCore('20', parents, { ...base, anchor }));
  const ranged = { ...anchor, ranges: [{ start: 0, end: 1 }], stamp: '2:abc' };
  const stamped = { ...anchor, ranges: [{ start: 0, end: 1 }], stamp: 'other' };
  assert.equal(makeContentVersion('20', [], { ...base, anchor: ranged }).id, makeContentVersion('20', [], { ...base, anchor: stamped }).id);
  assert.deepEqual(
    contentVersionCandidatesFromCore('20', [], { ...base, anchor: ranged }),
    contentVersionCandidates('20', [], { ...base, anchor: ranged }),
  );
  assert.equal(contentVersionCandidates('20', [], { ...base, anchor: ranged }).length, 2);
});

test('kindTransition 与 todoStart 随版本绑定校验值', () => {
  const origin = { read: 1, later: 3, sort: 2, paused: false, pending: 4 };
  const value = {
    ...base, priority: 4, priorityScale: 'ascending-v1',
    todoStart: { due: 1700000000000, origin, checksum: '' },
    kindTransition: {
      event: '12345678-1234-1234-1234-123456789abc', before: hex('a'), after: hex('b'),
      due: 1700000000000, reverse: false, origin, checksum: '',
    },
  };
  const version = makeContentVersion('n4', [], value);
  assert.deepEqual(version, contentVersionFromCore('n4', [], value));
  assert.match(version.value.todoStart.checksum, /^[a-f0-9]{64}$/u);
  assert.match(version.value.kindTransition.checksum, /^[a-f0-9]{64}$/u);
  assert.doesNotThrow(() => validateContentVersion(version));
});

test('非法内容仍由 validateContentVersion 拒绝，makeContentVersion 不提前校验', () => {
  const badHighlight = { ...base, anchor: { quote: '正文', prefix: '', suffix: '', highlight: 'unknown' } };
  const version = makeContentVersion('node-child', [], badHighlight);
  assert.match(version.id, /^[a-f0-9]{64}$/u);
  assert.throws(() => validateContentVersion(version), /锚点/);
  assert.throws(() => contentVersionFromCore('node-child', [], badHighlight));
  const badPriority = { ...base, kind: 'topic', priority: 11, priorityScale: 'ascending-v1' };
  const priorityVersion = makeContentVersion('node-child', [], badPriority);
  assert.match(priorityVersion.id, /^[a-f0-9]{64}$/u);
  assert.throws(() => validateContentVersion(priorityVersion), /内容/);
  assert.ok(contentVersionCandidates('node-child', [], badPriority).every(id => /^[a-f0-9]{64}$/u.test(id)));
});
