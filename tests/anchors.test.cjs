const {test}=require('node:test');
const assert=require('node:assert/strict');
const {makeAnchor,remapAnchor,anchorRanges,anchorSpans}=require('../dist/storage-test.cjs');

const ranges=anchor=>anchorRanges(anchor).map(range=>[range.start,range.end]);

test('锚点锁文字：在中间插入内容会断成两段，插入的部分不高亮',()=>{
  const old='ABCDEF';
  const anchor=makeAnchor(old,0,6);
  const next=remapAnchor(old,'ABCxDEF',anchor);
  assert.ok(next);
  assert.deepEqual(ranges(next),[[0,3],[4,7]]);
  assert.equal(next.quote,'ABCDEF','断开后仍把两段文字拼在一起');
});

test('锚点锁文字：删掉中间只留两侧，删除的部分不算高亮',()=>{
  const old='ABCDEF';
  const anchor=makeAnchor(old,0,6);
  const next=remapAnchor(old,'ABEF',anchor);
  assert.ok(next);
  assert.deepEqual(ranges(next),[[0,4]]);
  assert.equal(next.quote,'ABEF');
});

test('锚点锁文字：整段被删光就丢掉锚点',()=>{
  const old='ABCDEF';
  const anchor=makeAnchor(old,0,6);
  assert.equal(remapAnchor(old,'XYZ',anchor),null);
});

test('锚点锁文字：前后加字不动区间（不再自动扩缩）',()=>{
  const old='ABCDEF';
  const anchor=makeAnchor(old,2,4);
  const next=remapAnchor(old,'xxABCDEFyy',anchor);
  assert.ok(next);
  assert.deepEqual(ranges(next),[[4,6]]);
  assert.equal(next.quote,'CD');
});

test('多段锚点在正文里按段高亮，越界时退回按文字定位',()=>{
  const text='ABCxDEF';
  const anchor={...makeAnchor('ABCDEF',0,6),ranges:[{start:0,end:3},{start:4,end:7}],quote:'ABCDEF'};
  assert.deepEqual(anchorSpans(text,anchor).map(range=>[range.start,range.end]),[[0,3],[4,7]]);
  // 模拟老数据：没有指纹，只能按文字定位、定位不到就退回还能用的区间
  const stale={...anchor,ranges:[{start:0,end:3},{start:40,end:47}],stamp:undefined};
  const spans=anchorSpans(text,stale);
  assert.ok(spans.length>=1);
});

test('老数据没有 ranges 时按 start + quote 长度算一段',()=>{
  const legacy={quote:'CD',prefix:'AB',suffix:'EF',start:2};
  assert.deepEqual(ranges(legacy),[[2,4]]);
});
