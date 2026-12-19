const assert = require('node:assert/strict');
const { test } = require('node:test');
const { join } = require('node:path');
const { EditorState, EditorSelection } = require('@codemirror/state');
const { history, undo, redo } = require('@codemirror/commands');
const { markdown, markdownLanguage, insertNewlineContinueMarkup } = require('@codemirror/lang-markdown');

const { outputFiles } = require('esbuild').buildSync({
  entryPoints: [join(__dirname, '../src/ui/editor/list-indent.ts')],
  platform: 'node', format: 'cjs', bundle: true, packages: 'external', write: false,
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, require);
const { exitEmptyTask } = mod.exports;

function editor(doc, selection = { anchor: doc.length }, readOnly = false) {
  const state = EditorState.create({
    doc, selection,
    extensions: [
      EditorState.readOnly.of(readOnly), EditorState.allowMultipleSelections.of(true), history(),
      markdown({ base: markdownLanguage, extensions: [{ remove: ['IndentedCode'] }] }),
    ],
  });
  const view = { state, composing: false, dispatch: tr => { view.state = tr.state; } };
  return view;
}

test('已勾任务续为未勾，第二次回车退出一层，撤销和重做保留精确正文与光标', () => {
  for (const [doc, next, exit] of [
    ['- [x] 完成', '- [ ] ', ''],
    ['  * [X] 缩进', '  * [ ] ', ''],
    ['+ [ ] 父\n  + [x] 子', '  + [ ] ', '+ [ ] '],
    ['> - [x] 引用', '> - [ ] ', '> '],
  ]) {
    const view = editor(doc);
    assert.equal(exitEmptyTask(view), false);
    assert.ok(insertNewlineContinueMarkup(view));
    const continued = doc + '\n' + next;
    assert.equal(view.state.doc.toString(), continued);
    assert.ok(exitEmptyTask(view));
    assert.equal(view.state.doc.toString(), doc + '\n' + exit);
    assert.equal(view.state.selection.main.head, view.state.doc.length);
    assert.ok(undo(view));
    assert.equal(view.state.doc.toString(), continued);
    assert.equal(view.state.selection.main.head, continued.length);
    assert.ok(redo(view));
    assert.equal(view.state.doc.toString(), doc + '\n' + exit);
  }
});

test('代码围栏、普通列表、非空任务、组合输入、只读和非单光标不由空任务命令处理', () => {
  const doc = '- [x] 完成\n- [ ] ';
  for (const view of [
    editor('~~~md\n- [ ] '), editor('- 普通\n- '), editor('1. 列表\n2. '), editor(doc + '内容'),
    { ...editor(doc), composing: true }, editor(doc, undefined, true),
    editor(doc, { anchor: doc.length - 1 }), editor(doc, { anchor: 2, head: doc.length }),
    editor(doc, EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(doc.length)], 1)),
  ]) {
    const before = view.state;
    assert.equal(exitEmptyTask(view), false);
    assert.equal(view.state, before);
  }
});
