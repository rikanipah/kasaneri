const {test}=require('node:test');
const assert=require('node:assert/strict');
const {parseSearch}=require('../dist/storage-test.cjs');

test('搜索语法：字段、否定、比较符与全文',()=>{
  const parsed=parseSearch('deck:日语 tag:leech is:buried -tag:hold prop:ivl>=7 生词');
  assert.equal(parsed.error,undefined);
  const terms=parsed.terms;
  const deck=terms.find(t=>t.field==='deck');
  assert.equal(deck.value,'日语');
  const tag=terms.find(t=>t.field==='tag'&&!t.negated);
  assert.equal(tag.value,'leech');
  const negated=terms.find(t=>t.negated);
  assert.equal(negated.field,'tag');
  assert.equal(negated.value,'hold');
  const is=terms.find(t=>t.field==='is');
  assert.equal(is.value,'buried');
  const prop=terms.find(t=>t.field==='prop');
  assert.equal(prop.key,'ivl');
  assert.equal(prop.op,'>=');
  assert.equal(prop.value,'7');
  const free=terms.find(t=>t.field===''&&t.value==='生词');
  assert.ok(free);
});

test('搜索语法：引号、review 简写、异常输入',()=>{
  const quoted=parseSearch('"two words" review:3');
  assert.equal(quoted.terms[0].value,'two words');
  const review=quoted.terms.find(t=>t.field==='review');
  assert.equal(review.op,'<=');
  assert.equal(review.value,'3');
  const bad=parseSearch('prop:ivl>=abc');
  assert.ok(bad.error);
  const or=parseSearch('tag:a or tag:b');
  assert.ok(or.terms.some(t=>t.value==='__OR__'));
});
