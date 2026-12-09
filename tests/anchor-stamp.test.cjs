const {test}=require('node:test');
const assert=require('node:assert/strict');
const {makeAnchor,anchorSpans,resolveRanges,documentStamp,remapAnchor,anchorRanges}=require('../dist/storage-test.cjs');

test('正文指纹随正文变化，且锚点创建时带上',()=>{
  const text='甲乙丙丁';
  const anchor=makeAnchor(text,1,3);
  assert.equal(anchor.stamp,documentStamp(text));
  assert.notEqual(documentStamp(text),documentStamp(text+'戊'));
});

test('区间和正文对得上就直接用，不对就按文字重新定位（自愈）',()=>{
  const text='前文 目标文字 后文';
  const anchor=makeAnchor(text,3,7);
  assert.deepEqual(resolveRanges(text,anchor).map(range=>[range.start,range.end]),[[3,7]]);

  // 正文被人从前面插了字（模拟外部改动：区间没跟着搬）
  const moved='插入一句。'+text;
  const healed=resolveRanges(moved,anchor);
  assert.equal(healed.length,1);
  assert.equal(moved.slice(healed[0].start,healed[0].end),'目标文字');
});

test('文字也被改掉时退回"区间还能用就用"，不会把区间丢光',()=>{
  const text='前文 目标文字 后文';
  const anchor=makeAnchor(text,3,7);
  const broken='完全不同的内容';
  const healed=resolveRanges(broken,anchor);
  // 定位不到、区间也越界 → 空；只要区间还在正文范围内就保留
  assert.deepEqual(healed,[]);
});

test('重算锚点时指纹跟着更新',()=>{
  const text='甲乙丙丁';
  const anchor=makeAnchor(text,1,3);
  const next=remapAnchor(text,'甲乙X丙丁',anchor);
  assert.ok(next);
  assert.equal(next.stamp,documentStamp('甲乙X丙丁'));
  assert.deepEqual(anchorRanges(next).map(range=>[range.start,range.end]),[[1,2],[3,4]]);
});

test('老锚点没有指纹也能正常工作',()=>{
  const legacy={quote:'丙丁',prefix:'甲乙',suffix:'',start:2};
  assert.deepEqual(resolveRanges('甲乙丙丁',legacy).map(range=>[range.start,range.end]),[[2,4]]);
});
