/** 选卡保存只等待确切编辑者，并在关闭、重载和迟到回执时保守退出。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { setImmediate: next } = require('node:timers/promises');
const { join } = require('node:path');
const { buildSync } = require('esbuild');
const bundle = buildSync({
  entryPoints: [join(__dirname, '../src/app/ipc-host/card-move-save.ts')],
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
}).outputFiles[0].text;
const compiled = { exports: {} };
new Function('module', 'exports', 'require', bundle)(compiled, compiled.exports, require);
const { createCardMoveSave } = compiled.exports;

function windowFixture() {
  const events = [];
  return Object.assign(new EventEmitter(), {
    events,
    isDestroyed: () => false,
    isCrashed: () => false,
    isLoadingMainFrame: () => false,
    send: (channel, token, cards) => { assert.equal(channel,'reading:card-move-save'); events.push({token,cards}); },
  });
}

function fixture(timeout) {
  const ipc = new EventEmitter();
  const owner = windowFixture(), selected = windowFixture(), unrelated = windowFixture();
  const byEditor = new Map([[selected, ['A1', 'B']], [unrelated, ['C']]]);
  const barrier = createCardMoveSave(ids => new Map(
    [...byEditor].map(([wc, all]) => [wc, all.filter(id => ids.has(id))]).filter(([, affected]) => affected.length),
  ), timeout);
  barrier.bind(ipc);
  const reply = (wc, token, ok) => ipc.emit('reading:card-move-saved', {sender:wc}, token, ok);
  return { owner, selected, unrelated, byEditor, barrier, reply };
}

test('move asks only windows and IDs that intersect the actual removal scope', async () => {
  const { owner, selected, unrelated, barrier, reply } = fixture();
  const request = barrier.acquire(owner, ['A', 'A1']);
  assert.equal(barrier.has('A'), true);
  assert.equal(barrier.has('B'), false);
  assert.equal(unrelated.events.length, 0);
  assert.equal(owner.events.length, 0);
  assert.deepEqual(selected.events[0].cards, ['A1']);
  const { token } = selected.events[0];
  let ready = false;
  void request.then(() => { ready = true; });
  reply(unrelated, token, true);
  await next();
  assert.equal(ready, false);
  reply(selected, token, true);
  const lease = await request;
  lease.assertValid();
  assert.equal(barrier.has('A1'), true);
  const disjoint = await barrier.acquire(owner, ['D']);
  await assert.rejects(barrier.acquire(unrelated, ['A1']));
  disjoint.release();
  lease.release();
  lease.release();
  assert.equal(barrier.has('A1'), false);
  assert.deepEqual(selected.events[1], {token,cards:null});
  assert.equal(selected.events.length, 2);
  assert.equal(unrelated.events.length, 0);
});

test('refusal and timeout each release only their own cards and let a valid retry start', async () => {
  for (const mode of ['refused', 'timed-out']) {
    const { owner, selected, barrier, reply } = fixture(50);
    const request = barrier.acquire(owner, ['A1']);
    const { token } = selected.events[0];
    if (mode === 'refused') reply(selected, token, false);
    await assert.rejects(request, /保存失败.*移除导出已取消/);
    reply(selected, token, true);
    assert.equal(barrier.has('A1'), false);
    assert.deepEqual(selected.events[1], {token,cards:null});
    const retry = barrier.acquire(owner, ['A1']);
    const nextToken = selected.events[2].token;
    assert.notEqual(nextToken, token);
    reply(selected, nextToken, true);
    (await retry).release();
  }
});

test('navigation invalidates a granted save, and a new matching renderer is never accepted silently', async () => {
  for (const mode of ['owner-navigates','editor-crash','new-matching-editor']) {
    const { owner, selected, unrelated, byEditor, barrier, reply } = fixture();
    const request = barrier.acquire(owner, ['A1']);
    reply(selected, selected.events[0].token, true);
    const lease = await request;
    if (mode === 'owner-navigates') owner.emit('did-start-loading');
    if (mode === 'editor-crash') selected.emit('render-process-gone');
    if (mode === 'new-matching-editor') byEditor.set(unrelated, ['A1']);
    assert.throws(() => lease.assertValid(), /保存失败.*移除导出已取消/);
    lease.release();
    assert.equal(barrier.has('A1'), false);
  }
});

test('a hold blocks document and imported-object edits only in the locked view, and pending input is tracked separately', () => {
  const fsBundle = buildSync({
    stdin: {
      contents: [
        "export { EditorState } from '@codemirror/state';",
        "export { EditorView } from '@codemirror/view';",
        "export { holdEditorWrites, beginEditorInput, hasPendingEditorInput } from './src/ui/editor/write-hold';",
        "export { attachmentField, setAttachmentObjects } from './src/ui/editor/attachments';",
      ].join('\\n').replaceAll('\\n','\n'),
      resolveDir: join(__dirname,'..'),
      loader:'ts',
    },
    platform:'node',format:'cjs',bundle:true,write:false,
  }).outputFiles[0].text;
  const mod={exports:{}};
  new Function('module','exports','require',fsBundle)(mod,mod.exports,require);
  const {EditorState,EditorView,holdEditorWrites,beginEditorInput,hasPendingEditorInput,attachmentField,setAttachmentObjects}=mod.exports;
  const setup=()=>({
    state:EditorState.create({doc:'abc',extensions:[attachmentField]}),
    dispatch(spec){ this.state=this.state.update(spec).state; },
  });
  const affected=setup(),other=setup();
  const finishA=beginEditorInput(affected), finishB=beginEditorInput(affected);
  assert.equal(hasPendingEditorInput(affected),true);
  assert.equal(hasPendingEditorInput(other),false);
  finishA();finishA();
  assert.equal(hasPendingEditorInput(affected),true);
  finishB();
  assert.equal(hasPendingEditorInput(affected),false);
  const release=holdEditorWrites(affected), overlapping=holdEditorWrites(affected);
  assert.equal(affected.state.readOnly,true);
  assert.equal(affected.state.facet(EditorView.editable),false);
  other.dispatch({changes:{from:3,insert:'!'}});
  affected.dispatch({changes:{from:3,insert:'!'}});
  affected.dispatch({effects:setAttachmentObjects.of([{at:1,embed:{assetId:'demo',display:'',boxes:[],mask:null}}])});
  assert.equal(other.state.doc.toString(),'abc!');
  assert.equal(affected.state.doc.toString(),'abc');
  assert.deepEqual(affected.state.field(attachmentField),[]);
  release();
  assert.equal(affected.state.readOnly,true);
  overlapping();
  affected.dispatch({changes:{from:3,insert:'?'}});
  assert.equal(affected.state.doc.toString(),'abc?');
});
