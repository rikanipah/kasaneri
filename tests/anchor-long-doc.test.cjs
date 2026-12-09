// 长文锚点：>400 行不再整篇退化成一次前后缀映射。
// 真实编辑几乎总是局部修改，剥掉首尾未变行、中间按唯一行切块之后，
// 没动过的段落锚点必须原样平移过去（以前是 0/20 全丢）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeAnchor, remapAnchor, anchorRanges } = require('../dist/storage-test.cjs');

const ranges = value => anchorRanges(value).map(range => [range.start, range.end]);

function buildDoc(lines) {
  const parts = [];
  let offset = 0;
  const starts = [];
  for (let index = 0; index < lines; index++) {
    starts.push(offset);
    const line = `第 ${index} 行：这是渐进阅读材料里的第 ${index} 段，内容各不相同以便定位。`;
    parts.push(line);
    offset += line.length + 1;
  }
  return { text: parts.join('\n'), starts };
}

function anchorOf(text, starts, line, length) {
  return makeAnchor(text, starts[line], starts[line] + length);
}

function twoRangeAnchor(text, starts, firstLine, secondLine, length) {
  const base = makeAnchor(text, starts[firstLine], starts[firstLine] + length);
  return {
    ...base,
    ranges: [
      { start: starts[firstLine], end: starts[firstLine] + length },
      { start: starts[secondLine], end: starts[secondLine] + length },
    ],
    quote: text.slice(starts[firstLine], starts[firstLine] + length) + text.slice(starts[secondLine], starts[secondLine] + length),
  };
}

// 首行开头加 1 字、末行结尾加 1 字：中间所有行都该整体右移 1
function editBothEnds(text) {
  const lastBreak = text.lastIndexOf('\n');
  return 'X' + text.slice(0, lastBreak + 1) + text.slice(lastBreak + 1) + 'Y';
}

for (const total of [450, 2000]) {
  test(`${total} 行长文首尾各改 1 字：中间 20 个单段与双段锚点全部保留并平移`, () => {
    const { text, starts } = buildDoc(total);
    const next = editBothEnds(text);
    const picked = [];
    for (let index = 0; index < 20; index++) picked.push(30 + index * Math.floor((total - 60) / 20));
    let single = 0, dual = 0;
    for (const line of picked) {
      const singleAnchor = anchorOf(text, starts, line, 12);
      const remapped = remapAnchor(text, next, singleAnchor);
      assert.ok(remapped, `第 ${line} 行单段锚点不该丢`);
      assert.deepEqual(ranges(remapped), [[starts[line] + 1, starts[line] + 13]], `第 ${line} 行单段锚点应精确右移 1`);
      assert.equal(remapped.quote, singleAnchor.quote, '未改动的文字不该变');
      single++;

      const dualAnchor = twoRangeAnchor(text, starts, line, line + 1, 10);
      const dualRemapped = remapAnchor(text, next, dualAnchor);
      assert.ok(dualRemapped, `第 ${line} 行双段锚点不该丢`);
      assert.deepEqual(
        ranges(dualRemapped),
        [[starts[line] + 1, starts[line] + 11], [starts[line + 1] + 1, starts[line + 1] + 11]],
        `第 ${line} 行双段锚点两段都应右移 1`,
      );
      dual++;
    }
    assert.equal(single, 20);
    assert.equal(dual, 20);
  });
}

test('长文中间插入空行：只让后面的锚点整体平移 1，前面的不动', () => {
  const { text, starts } = buildDoc(600);
  const breakAt = text.indexOf('\n', starts[300]);
  const next = text.slice(0, breakAt) + '\n' + text.slice(breakAt);
  const before = remapAnchor(text, next, anchorOf(text, starts, 120, 12));
  const after = remapAnchor(text, next, anchorOf(text, starts, 480, 12));
  assert.ok(before && after);
  assert.deepEqual(ranges(before), [[starts[120], starts[120] + 12]], '插入点之前的锚点不动');
  assert.deepEqual(ranges(after), [[starts[480] + 1, starts[480] + 13]], '插入点之后的锚点右移 1');
});

test('长文中间删掉一行：被删行之后的锚点左移，其他锚点不动', () => {
  const { text, starts } = buildDoc(600);
  const from = starts[300], to = text.indexOf('\n', from) + 1;
  const next = text.slice(0, from) + text.slice(to);
  const before = remapAnchor(text, next, anchorOf(text, starts, 120, 12));
  const after = remapAnchor(text, next, anchorOf(text, starts, 480, 12));
  assert.ok(before && after);
  assert.deepEqual(ranges(before), [[starts[120], starts[120] + 12]]);
  const shift = to - from;
  assert.deepEqual(ranges(after), [[starts[480] - shift, starts[480] - shift + 12]]);
});

test('1,000 轮随机插删：区间不越界、不乱序、不重叠', () => {
  let seed = 20261202;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const alphabet = '甲乙丙丁戊己庚辛壬癸\n\n段落文字';
  let violations = 0;
  for (let round = 0; round < 1000; round++) {
    let text = '';
    for (let index = 0; index < 300; index++) text += alphabet[Math.floor(random() * alphabet.length)];
    const from = Math.floor(random() * text.length), length = Math.max(1, Math.floor(random() * 40));
    const anchor = makeAnchor(text, from, Math.min(text.length, from + length));
    let next = text;
    for (let step = 0; step < 3; step++) {
      const at = Math.floor(random() * next.length);
      const cut = Math.min(next.length, at + Math.floor(random() * 20));
      const insert = random() < 0.5 ? '' : alphabet.slice(0, 1 + Math.floor(random() * 6));
      next = next.slice(0, at) + insert + next.slice(cut);
    }
    const remapped = remapAnchor(text, next, anchor);
    if (!remapped) continue;
    const list = anchorRanges(remapped);
    for (let index = 0; index < list.length; index++) {
      const range = list[index];
      if (!(range.start >= 0 && range.end <= next.length && range.end > range.start)) violations++;
      if (index > 0 && range.start < list[index - 1].end) violations++;
    }
  }
  assert.equal(violations, 0, '随机插删不应产生越界或重叠区间');
});
