// 两套区间算法的一致性：编辑事务（transformRanges）与正文差异重算（remapAnchor）。
// 事务路径是精确的，差异路径只用于同步回放/导入这类没有事务信息的场合；
// 这里锁住「能给出一致答案的场景」，重复字符导致无法判定时只要求不画到无关文字上。
const test=require('node:test');
const assert=require('node:assert/strict');
const {makeAnchor,remapAnchor,transformRanges,anchorRanges}=require('../dist/storage-test.cjs');

const ranges=value=>value.map(range=>[range.start,range.end]);
const byTransform=(text,from,to,changes)=>ranges(transformRanges(anchorRanges(makeAnchor(text,from,to)),changes));
const byDiff=(text,next,from,to)=>{
  const anchor=makeAnchor(text,from,to);
  const remapped=remapAnchor(text,next,anchor);
  return remapped?ranges(anchorRanges(remapped)):[];
};

test('在锚点前插入同样的字：差异重算不会把高亮挪到新插入的字上',()=>{
  // 原文 ABC，锚点 A；在开头又插入一个 A
  assert.deepEqual(byTransform('ABC',0,1,[{fromA:0,toA:0,fromB:0,toB:1}]),[[1,2]]);
  assert.deepEqual(byDiff('ABC','AABC',0,1),[[1,2]]);
});

test('锚点后插入相同文字：两套算法都不把新文字并进来',()=>{
  assert.deepEqual(byTransform('ABCABC',0,3,[{fromA:3,toA:3,fromB:3,toB:6}]),[[0,3]]);
  assert.deepEqual(byDiff('ABCABC','ABCABCABC',0,3),[[0,3]]);
});

test('锚点里的字被替换掉：两套算法都丢掉锚点',()=>{
  assert.deepEqual(byTransform('ABCDEF',1,3,[{fromA:1,toA:3,fromB:1,toB:2}]),[]);
  assert.deepEqual(byDiff('ABCDEF','AXDEF',1,3),[]);
});

test('锚点前面的文字被改：位置不动，两套算法一致',()=>{
  assert.deepEqual(byTransform('foo bar',4,7,[{fromA:0,toA:3,fromB:0,toB:3}]),[[4,7]]);
  assert.deepEqual(byDiff('foo bar','baz bar',4,7),[[4,7]]);
});

test('重复字符无法判定时只保证文字没变，位置以差异重算为准',()=>{
  // aaaa 的 [1,3) 前插入一个 a：事务能算出 [2,4)，差异重算只能保证高亮还是两个 a
  const remapped=remapAnchor('aaaa','aaaaa',makeAnchor('aaaa',1,3));
  assert.equal(remapped.quote,'aa');
  assert.equal(remapped.ranges.length,1);
  assert.equal(remapped.ranges[0].end-remapped.ranges[0].start,2);
});
