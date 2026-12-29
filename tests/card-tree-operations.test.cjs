// 卡片允许同名，四棵树不提供整卡剪切、复制和粘贴；正文/答案保留文本剪贴板操作。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('桌面四棵树与浏览菜单不提供整卡剪切、复制、粘贴', () => {
  const menus = read('src/ui/preferences/context-menu-settings.ts');
  for (const scene of ['folder:', 'topic:', 'material:', 'cloze:', 'browser:', 'selection:', 'relation:']) {
    const start = menus.indexOf(scene);
    assert.ok(start >= 0, scene);
    const end = menus.indexOf('],', start);
    const body = menus.slice(start, end);
    for (const word of ['剪切', '复制', '粘贴']) assert.equal(body.includes(word), false, `${scene} 不应含 ${word}`);
  }
  assert.match(menus, /editor: \['正文或答案',[\s\S]*?\['粘贴'/);
  assert.match(menus, /'复制图片'|'复制音频'|'剪切音频'/);
});
