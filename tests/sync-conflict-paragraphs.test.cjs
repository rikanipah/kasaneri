// 隔离验证内容冲突段落级差异：纯函数切块/比对 + 轻量假 DOM 渲染富文本与既有对比契约。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const outDir = mkdtempSync(join(tmpdir(), 'kn-conflict-paragraphs-'));
after(() => rmSync(outDir, { recursive: true, force: true }));

function bundle(entry, name) {
  const outfile = join(outDir, name);
  buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', target: 'node22', outfile, logLevel: 'silent' });
  return require(outfile);
}

const paragraphs = bundle('src/ui/preferences/sync-conflicts-paragraphs.ts', 'paragraphs.cjs');
const content = bundle('src/ui/preferences/sync-conflicts-content.ts', 'content.cjs');

class FakeNode {
  constructor() {
    this.parentNode = null;
  }
  replaceWith(node) {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    node.parentNode = parent;
    parent.children[index] = node;
    this.parentNode = null;
  }
}

class FakeText extends FakeNode {
  constructor(text) {
    super();
    this.nodeType = 3;
    this.data = String(text);
  }
  get textContent() {
    return this.data;
  }
}

class FakeElement extends FakeNode {
  constructor(tag) {
    super();
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = new Map();
    this._className = '';
    this.onclick = null;
    this.onerror = null;
  }
  get className() {
    return this._className;
  }
  set className(value) {
    this._className = String(value);
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'class') this._className = String(value);
  }
  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }
  append(...nodes) {
    for (const node of nodes) {
      const child = typeof node === 'string' ? new FakeText(node) : node;
      child.parentNode = this;
      this.children.push(child);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  get textContent() {
    return this.children.map(child => child.textContent).join('');
  }
  set textContent(value) {
    this.children = [];
    if (value !== '' && value != null) {
      const child = new FakeText(value);
      child.parentNode = this;
      this.children.push(child);
    }
  }
}

globalThis.document = {
  createElement: tag => new FakeElement(tag),
  createTextNode: text => new FakeText(text),
};

function walk(node, visit) {
  visit(node);
  if (node.children) for (const child of node.children) walk(child, visit);
}
function hasClass(node, cls) {
  return node.nodeType === 1 && node.className.split(/\s+/).includes(cls);
}
function byClass(root, cls) {
  const out = [];
  walk(root, node => {
    if (hasClass(node, cls)) out.push(node);
  });
  return out;
}
function byTag(root, tag) {
  const out = [];
  walk(root, node => {
    if (node.nodeType === 1 && node.tagName === tag.toUpperCase()) out.push(node);
  });
  return out;
}
function first(root, predicate) {
  let found = null;
  walk(root, node => {
    if (!found && predicate(node)) found = node;
  });
  return found;
}

const assetA = 'a'.repeat(64);
const assetB = 'b'.repeat(64);
const embedA = `![[asset:${assetA}|ir-name=${encodeURIComponent('图 1.png')}]]`;
const embedB = `![[asset:${assetB}|ir-name=${encodeURIComponent('音 1.mp3')}]]`;

test('splitParagraphBlocks 按空行切段，保留围栏代码块并让附件独立成块', () => {
  assert.deepEqual(paragraphs.splitParagraphBlocks('第一段第一行\n第一段第二行\n\n第二段'), [
    { kind: 'text', text: '第一段第一行\n第一段第二行' },
    { kind: 'text', text: '第二段' },
  ]);
  assert.deepEqual(paragraphs.splitParagraphBlocks('甲\r\n\r\n\r\n   \r\n乙\r\n'), [
    { kind: 'text', text: '甲' },
    { kind: 'text', text: '乙' },
  ]);
  assert.deepEqual(paragraphs.splitParagraphBlocks(''), []);
  assert.deepEqual(paragraphs.splitParagraphBlocks('  \n\n \t'), []);

  const withEmbed = paragraphs.splitParagraphBlocks(`前文 ${embedA} 后文`);
  assert.equal(withEmbed.length, 3);
  assert.deepEqual(withEmbed[0], { kind: 'text', text: '前文' });
  assert.deepEqual(withEmbed[1], { kind: 'attachment', text: embedA });
  assert.deepEqual(withEmbed[2], { kind: 'text', text: '后文' });

  const fenced = paragraphs.splitParagraphBlocks('```md\n第一行\n\n第三行\n' + embedA + '\n```');
  assert.equal(fenced.length, 1);
  assert.equal(fenced[0].kind, 'text');
  assert.match(fenced[0].text, /第三行/);

  const unclosed = paragraphs.splitParagraphBlocks('~~~\n未闭合\n\n仍在代码块');
  assert.equal(unclosed.length, 1);
  assert.equal(unclosed[0].kind, 'text');
});

test('diffParagraphs 段内改一字标整段，连续差异段与附件差异分别标记', () => {
  const same = paragraphs.diffParagraphs('甲\n\n乙', '甲\n\n乙');
  assert.deepEqual([...same.leftDiff], []);
  assert.deepEqual([...same.rightDiff], []);

  const oneChar = paragraphs.diffParagraphs('甲\n\n乙丙\n\n丁', '甲\n\n乙丁\n\n丁');
  assert.deepEqual([...oneChar.leftDiff], [1]);
  assert.deepEqual([...oneChar.rightDiff], [1]);

  const multiLine = paragraphs.diffParagraphs('甲\n\n乙\n丙', '甲\n\n乙\n丙丁');
  assert.deepEqual([...multiLine.leftDiff], [1]);
  assert.deepEqual([...multiLine.rightDiff], [1]);

  const added = paragraphs.diffParagraphs('甲\n\n丙', '甲\n\n乙\n\n丙');
  assert.deepEqual([...added.leftDiff], []);
  assert.deepEqual([...added.rightDiff], [1]);

  const consecutive = paragraphs.diffParagraphs('头\n\n一\n\n二\n\n尾', '头\n\n一改\n\n二改\n\n尾');
  assert.deepEqual([...consecutive.leftDiff], [1, 2]);
  assert.deepEqual([...consecutive.rightDiff], [1, 2]);

  const attachmentChanged = paragraphs.diffParagraphs(`前文\n\n${embedA}\n\n后文`, `前文\n\n${embedB}\n\n后文`);
  assert.deepEqual([...attachmentChanged.leftDiff], [1]);
  assert.deepEqual([...attachmentChanged.rightDiff], [1]);

  const emptySide = paragraphs.diffParagraphs('', '新增段落\n\n第二段');
  assert.deepEqual([...emptySide.leftDiff], []);
  assert.deepEqual([...emptySide.rightDiff], [0, 1]);
});

test('renderParagraphRegion 安全渲染格式与高亮，仅差异段带 kn-conflict-diff', () => {
  const text = [
    '# 标题',
    '正文 **粗体** *斜体* ~~删除~~ ==高亮== `行内码` [好链](https://example.com) [坏链](javascript:alert(1)) [文件](file:///tmp/a.md)',
    '- 项一\n- 项二',
    '> 引用段',
    '![远程图](https://example.com/x.png)',
  ].join('\n\n');
  const region = paragraphs.renderParagraphRegion(text, new Set([1]));
  assert.equal(region.className, 'sync-editor-region');
  assert.equal(region.children.length, 5);
  assert.ok(!hasClass(region.children[0], 'kn-conflict-diff'));
  assert.ok(hasClass(region.children[1], 'kn-conflict-diff'));
  assert.ok(!hasClass(region.children[2], 'kn-conflict-diff'));

  const heading = first(region.children[0], node => node.tagName === 'H1');
  assert.equal(heading.textContent, '标题');
  const body = region.children[1];
  assert.equal(first(body, node => node.tagName === 'STRONG').textContent, '粗体');
  assert.equal(first(body, node => node.tagName === 'EM').textContent, '斜体');
  assert.equal(first(body, node => node.tagName === 'S').textContent, '删除');
  assert.equal(first(body, node => node.tagName === 'MARK').textContent, '高亮');
  assert.equal(first(body, node => node.tagName === 'CODE').textContent, '行内码');
  const anchors = byTag(body, 'a');
  assert.equal(anchors.length, 0);
  const links = byClass(body, 'sync-link');
  assert.deepEqual(links.map(node => node.textContent), ['好链', '文件']);
  for (const node of links) {
    assert.equal(node.getAttribute('href'), null);
    assert.equal(node.getAttribute('data-file-link'), null);
    assert.equal(node.onclick, null);
  }
  assert.equal(byClass(body, 'sync-file-link').length, 0);
  assert.equal(byClass(region, 'sync-attachment-media').length, 0);
  assert.ok(body.textContent.includes('javascript:alert(1)'));

  assert.equal(byTag(region.children[2], 'li').length, 2);
  assert.equal(first(region.children[3], node => node.tagName === 'BLOCKQUOTE').textContent, '引用段');
  assert.equal(byClass(region.children[4], 'sync-inline-image')[0].textContent, '远程图');
  assert.equal(byTag(region, 'img').length, 0);

  const answer = paragraphs.renderParagraphRegion('答案', new Set(), { isAnswer: true });
  assert.equal(answer.className, 'sync-editor-region is-answer');

  const empty = paragraphs.renderParagraphRegion('', new Set());
  assert.equal(empty.children.length, 0);
});

test('renderParagraphRegion 将原始 HTML 当文本，不生成脚本或事件元素', () => {
  const region = paragraphs.renderParagraphRegion(
    '<script>alert(1)</script>\n\n<img src=x onerror="alert(2)"> **安全**',
    new Set([1]),
  );
  assert.equal(byTag(region, 'script').length, 0);
  assert.equal(byTag(region, 'img').length, 0);
  assert.ok(region.textContent.includes('<script>alert(1)</script>'));
  assert.ok(region.textContent.includes('<img src=x onerror="alert(2)">'));
  const strong = first(region, node => node.tagName === 'STRONG');
  assert.equal(strong.textContent, '安全');
  assert.ok(hasClass(strong.parentNode.parentNode, 'kn-conflict-diff'));
});

test('附件块保留文件名与媒体展示，缺媒体地址或加载失败时回退为文件名条', () => {
  delete globalThis.reading;
  const offline = paragraphs.renderParagraphRegion(`前文\n\n${embedA}`, new Set([1]));
  const attachment = offline.children[1];
  assert.equal(attachment.className, 'sync-paragraph sync-attachment kn-conflict-diff');
  assert.equal(attachment.getAttribute('data-asset-id'), assetA);
  assert.equal(byClass(attachment, 'sync-attachment-chip')[0].textContent, '图 1.png');
  assert.equal(byTag(attachment, 'img').length, 0);

  globalThis.reading = { mediaUrl: id => `kn-media://${id}` };
  try {
    const online = paragraphs.renderParagraphRegion(`${embedA}\n\n${embedB}`, new Set([0]));
    const image = byTag(online.children[0], 'img')[0];
    assert.equal(image.className, 'sync-attachment-media');
    assert.equal(image.getAttribute('src'), `kn-media://${assetA}`);
    assert.equal(image.getAttribute('alt'), '图 1.png');
    assert.ok(hasClass(online.children[0], 'kn-conflict-diff'));
    image.onerror();
    assert.equal(byClass(online.children[0], 'sync-attachment-chip')[0].textContent, '图 1.png');

    const audio = byTag(online.children[1], 'audio')[0];
    assert.equal(audio.getAttribute('src'), `kn-media://${assetB}`);
    assert.equal(audio.getAttribute('controls'), '');
    assert.ok(!hasClass(online.children[1], 'kn-conflict-diff'));
  } finally {
    delete globalThis.reading;
  }
});

function version(id, value, extra = {}) {
  return { id, nodeId: 'n1', parents: [], value, ...extra };
}

function makeItem(localValue, remoteValue, remoteExtra = {}) {
  return {
    kind: 'content',
    nodeId: 'n1',
    localVersionId: 'v1',
    versions: [
      version('v1', localValue, { createdAt: Date.UTC(2026, 0, 2, 3, 4, 5) }),
      version('v2', remoteValue, { createdAt: Date.UTC(2026, 0, 3, 4, 5, 6), ...remoteExtra }),
    ],
  };
}

const topicLocal = { kind: 'topic', title: '标题甲', content: '共同段\n\n本地独有', answer: '', priority: 1, position: 0 };
const topicRemote = { kind: 'topic', title: '标题乙', content: '共同段\n\n远端独有', answer: '', priority: null, position: 0 };

test('renderContentCompare 固定左本机右对端，无旧下拉切换，差异统一用 kn-conflict-diff', () => {
  const chosen = [];
  const wrap = content.renderContentCompare(makeItem(topicLocal, topicRemote), true, (label, versionId) => {
    chosen.push([label, versionId]);
    const button = document.createElement('button');
    button.textContent = `${label}|${versionId}`;
    return button;
  });
  const grid = byClass(wrap, 'sync-compare-grid')[0];
  assert.ok(hasClass(grid, 'sync-editor-grid'));
  assert.equal(grid.children.length, 2);
  const [localPane, remotePane] = grid.children;
  assert.ok(hasClass(localPane, 'sync-editor-pane') && hasClass(localPane, 'is-local'));
  assert.ok(hasClass(remotePane, 'sync-editor-pane') && hasClass(remotePane, 'is-remote'));
  assert.equal(byTag(localPane, 'summary')[0].textContent, '本机版本');
  assert.equal(byTag(remotePane, 'summary')[0].textContent, '版本 2');
  assert.equal(byClass(wrap, 'sync-version-switcher').length, 0);
  assert.equal(byClass(wrap, 'sync-version-toggle').length, 0);
  assert.equal(byClass(wrap, 'sync-version-option').length, 0);

  const localTime = byClass(localPane, 'sync-editor-time')[0];
  const remoteTime = byClass(remotePane, 'sync-editor-time')[0];
  assert.ok(localTime.textContent && localTime.textContent !== '—');
  assert.ok(remoteTime.textContent && remoteTime.textContent !== '—');
  assert.notEqual(localTime.textContent, remoteTime.textContent);

  const localBlocks = byClass(byClass(localPane, 'sync-editor-region')[0], 'sync-paragraph');
  assert.equal(localBlocks.length, 2);
  assert.ok(!hasClass(localBlocks[0], 'kn-conflict-diff'));
  assert.ok(hasClass(localBlocks[1], 'kn-conflict-diff'));
  const remoteBlocks = byClass(byClass(remotePane, 'sync-editor-region')[0], 'sync-paragraph');
  assert.equal(remoteBlocks.length, 2);
  assert.ok(!hasClass(remoteBlocks[0], 'kn-conflict-diff'));
  assert.ok(hasClass(remoteBlocks[1], 'kn-conflict-diff'));

  const localTitle = byClass(localPane, 'sync-editor-title')[0];
  assert.ok(hasClass(localTitle, 'kn-conflict-diff'));
  assert.equal(localTitle.textContent, '标题甲');
  assert.ok(hasClass(byClass(remotePane, 'sync-editor-title')[0], 'kn-conflict-diff'));
  const localPrio = byClass(localPane, 'sync-editor-prio')[0];
  assert.ok(hasClass(localPrio, 'kn-conflict-diff'));
  assert.equal(byTag(remotePane, 'hr').length, 0);

  const footButtons = root => byClass(root, 'sync-compare-pane-foot').map(foot => foot.children[0].textContent);
  assert.deepEqual(footButtons(localPane), ['本机版本|v1']);
  assert.deepEqual(footButtons(remotePane), ['版本 2|v2']);
  assert.deepEqual(chosen, [['本机版本', 'v1'], ['版本 2', 'v2']]);

  const oldMarkers = ['is-local-diff', 'is-remote-diff', 'sync-diff-line'];
  for (const marker of oldMarkers) assert.equal(byClass(wrap, marker).length, 0);
});

test('renderContentCompare 右侧优先显示 originDeviceName，缺失或非法时退回版本编号', () => {
  const labels = [];
  const withDevice = content.renderContentCompare(
    makeItem(topicLocal, topicRemote, { originDeviceName: '  平板 A  ' }),
    true,
    label => {
      labels.push(label);
      return document.createElement('button');
    },
  );
  assert.equal(byTag(withDevice.children[0].children[1], 'summary')[0].textContent, '平板 A');
  assert.deepEqual(labels, ['本机版本', '平板 A']);

  const noDevice = content.renderContentCompare(makeItem(topicLocal, topicRemote), true, () => document.createElement('button'));
  assert.equal(byTag(noDevice.children[0].children[1], 'summary')[0].textContent, '版本 2');

  const badDevice = content.renderContentCompare(
    makeItem(topicLocal, topicRemote, { originDeviceName: '   ' }),
    true,
    () => document.createElement('button'),
  );
  assert.equal(byTag(badDevice.children[0].children[1], 'summary')[0].textContent, '版本 2');
});

test('renderContentCompare 检测卡显示分隔与答案差异', () => {
  const remoteCloze = {
    kind: 'cloze',
    title: '标题甲',
    content: '共同段\n\n远端独有',
    answer: '答案一',
    priority: 1,
    position: 0,
  };
  const wrap = content.renderContentCompare(makeItem(topicLocal, remoteCloze), true, () => document.createElement('button'));
  const remotePane = wrap.children[0].children[1];
  assert.equal(byTag(remotePane, 'hr').length, 1);
  const regions = byClass(remotePane, 'sync-editor-region');
  assert.equal(regions.length, 2);
  assert.ok(hasClass(regions[1], 'is-answer'));
  assert.ok(hasClass(byClass(regions[1], 'sync-paragraph')[0], 'kn-conflict-diff'));
  assert.equal(regions[1].textContent, '答案一');
  assert.ok(!hasClass(byClass(remotePane, 'sync-editor-title')[0], 'kn-conflict-diff'));
  assert.equal(byClass(remotePane, 'sync-editor-prio').length, 0);
});

test('renderContentCompare 删除版本显示名称与修改时间；失配时无按钮，未失配时仍可裁决', () => {
  const mismatchedWrap = content.renderContentCompare(
    makeItem(topicLocal, null, { originDeviceName: '平板 A' }),
    true,
    () => document.createElement('button'),
  );
  const deletedPane = mismatchedWrap.children[0].children[1];
  assert.equal(byTag(deletedPane, 'summary')[0].textContent, '平板 A');
  const timeEl = byClass(deletedPane, 'sync-editor-time')[0];
  assert.ok(timeEl.textContent && timeEl.textContent !== '—');
  assert.equal(byClass(deletedPane, 'is-deleted')[0].textContent, '该版本删除卡片');
  assert.equal(byClass(deletedPane, 'sync-editor-title').length, 0);
  assert.equal(byClass(deletedPane, 'sync-compare-pane-foot').length, 0);

  const chosenPush = [];
  const availableWrap = content.renderContentCompare(makeItem(topicLocal, null), false, (label, versionId) => {
    const button = document.createElement('button');
    button.textContent = `${label}|${versionId}`;
    button.onclick = () => chosenPush.push(versionId);
    return button;
  });
  const availablePane = availableWrap.children[0].children[1];
  assert.equal(byClass(availablePane, 'sync-editor-time')[0].textContent !== '—', true);
  const foot = byClass(availablePane, 'sync-compare-pane-foot')[0];
  assert.equal(foot.children[0].textContent, '版本 2|v2');
  foot.children[0].onclick();
  assert.deepEqual(chosenPush, ['v2']);
});
