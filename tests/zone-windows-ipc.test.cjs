const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readWindowFlags}=require('../dist/storage-test.cjs');

test('review and system query flags select full workspaces, and add flags carry the review deck',()=>{
  const review=readWindowFlags('?review=1');
  const system=readWindowFlags('?system=1');
  assert.equal(review.mode,'review');
  assert.equal(system.mode,'system');
  assert.equal(review.isSolo,false);
  assert.equal(system.isSolo,false);
  assert.equal(readWindowFlags('?review=0&system=0').mode,'main');
  const add=readWindowFlags('?add=1&reviewDeckId=review-deck%3Adefault&folderId=folder%3Aunfiled');
  assert.equal(add.addReviewDeckId,'review-deck:default');
  assert.equal(add.addFolderId,'folder:unfiled');
  assert.equal(add.mode,'add');
  assert.equal(add.isSolo,true);
  assert.equal(readWindowFlags('?card=note&review=1').cardId,'note');
  assert.equal(readWindowFlags('?reviewDeckId=review-deck%3Adefault').addReviewDeckId,null);
});
