// 快捷键就是 Alt+1~5（待办动作）与 Alt+A/S/D（建卡），三个建卡键一律全局作用域。
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {COMMANDS,DEFAULT_SHORTCUTS,shortcutFromEvent}=require('../dist/storage-test.cjs');

const command=id=>{
  const found=COMMANDS.find(item=>item.id===id);
  assert.ok(found,'命令表里没有 '+id);
  return found;
};

test('三个建卡键都是全局作用域：没有「先进编辑」的前置条件',()=>{
  for(const id of ['extract','cloze','blank'])assert.equal(command(id).scope,'global',id);
  assert.equal(command('extract').key,'Alt+D');
  assert.equal(command('cloze').key,'Alt+S');
  assert.equal(command('blank').key,'Alt+A');
});

test('复习里仍禁止评分键与搁置键（作用域没被一起放大）',()=>{
  // 评分键是 card 作用域，只在复习卡上生效；不要因为它们改成 global 而误伤
  assert.notEqual(command('editCard').scope,'global');
  assert.equal(command('again').key,'1');
  assert.equal(command('good').key,'3');
});

test('待办动作是 Alt+1~5，编辑当前卡片是 Alt+F',()=>{
  assert.deepEqual(
    [DEFAULT_SHORTCUTS.readDone,DEFAULT_SHORTCUTS.readLater,DEFAULT_SHORTCUTS.readSoon,
      DEFAULT_SHORTCUTS.readDismiss,DEFAULT_SHORTCUTS.enrollCard],
    ['Alt+1','Alt+2','Alt+3','Alt+4','Alt+5']);
  assert.equal(DEFAULT_SHORTCUTS.editCard,'Alt+F');
});

test('全部高亮开关默认键为 Ctrl+\\ 且 shortcutFromEvent 正确识别反斜杠组合键',()=>{
  assert.equal(command('toggleHighlightAll').scope,'global');
  assert.equal(DEFAULT_SHORTCUTS.toggleHighlightAll,'Ctrl+\\');
  assert.equal(
    shortcutFromEvent({key:'\\',code:'Backslash',ctrlKey:true,altKey:false,shiftKey:false,metaKey:false}),
    'Ctrl+\\',
  );
});
