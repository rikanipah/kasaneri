const {test} = require('node:test');
const assert = require('node:assert/strict');
const {normalizeSettings,DEFAULT_SETTINGS}=require('../dist/storage-test.cjs');

test('外观默认深色，保留三种模式，异常旧值回到深色',()=>{
  assert.equal(DEFAULT_SETTINGS.theme,'dark');
  for (const mode of ['dark','light','system']) {
    const settings=normalizeSettings({theme:mode});
    assert.equal(settings.theme,mode);
    assert.equal(normalizeSettings(JSON.parse(JSON.stringify(settings))).theme,mode);
  }
  for (const theme of [undefined,null,'unknown',false,0,{}]) {
    assert.equal(normalizeSettings({theme}).theme,'dark');
  }
});
