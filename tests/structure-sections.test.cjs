const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

const result = buildSync({
  stdin: {
    contents: `
      export { structureSectionOf, groupStructureSections, countConflictItems } from './src/features/sync/conflict-sections';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  loader: { '.md': 'text' },
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', result.outputFiles[0].text)(mod, mod.exports, require);
const { structureSectionOf, groupStructureSections, countConflictItems } = mod.exports;

const item = (nodeId, fields = {}) => ({ kind: 'structure', nodeId, headId: 'h', reason: 'structure', canKeepLocal: true, ...fields });

test('结构冲突按分区归类且旧记录归待办', () => {
  assert.equal(structureSectionOf(item('a', { partition: 'memory' })), 'memory');
  assert.equal(structureSectionOf(item('b', { section: 'system' })), 'system');
  assert.equal(structureSectionOf(item('c', { partition: null, section: 'memory' })), 'memory');
  assert.equal(structureSectionOf(item('d', { partition: 'unknown', section: 'system' })), 'todo');
  assert.equal(structureSectionOf(item('e')), 'todo');
});

test('三个分区入口固定顺序且不伪造缺失分区', () => {
  const items = [
    item('a', { partition: 'memory' }),
    item('b', { section: 'system' }),
    item('c', { partition: 'memory' }),
    item('d'),
  ];
  const sections = groupStructureSections(items);
  assert.deepEqual(sections.map(section => section.id), ['todo', 'system', 'memory']);
  assert.deepEqual(sections.map(section => section.items.map(entry => entry.nodeId)), [['d'], ['b'], ['a', 'c']]);
  assert.equal(countConflictItems(items, []).structure, 3);
});
