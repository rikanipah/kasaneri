const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { buildSync } = require('esbuild');

// 仅模拟日历需要的 DOM，年份切换、日期格与悬浮提示均使用实际渲染代码。
class Element {
  children = [];
  style = {};
  classList = { contains: () => false, add: key => (this[key] = true), remove: key => (this[key] = false) };
  append(...nodes) {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(key, value) { this[key] = value; }
  addEventListener(key, listener) { this[key] = listener; }
  closest() { return null; }
  all() { return [this, ...this.children.flatMap(child => child.all())]; }
}

test('复习日历跨年往返，悬浮提示按当前日期格显示日期和次数', () => {
  const { outputFiles } = buildSync({
    entryPoints: [resolve(__dirname, '../src/ui/statistics/statistics-calendar.ts')],
    bundle: true, write: false, platform: 'node', format: 'cjs',
  });
  const document = {
    createElement: () => new Element(), createElementNS: () => new Element(),
    documentElement: new Element(), body: new Element(),
  };
  const runtime = { exports: {} };
  new Function('module', 'exports', 'require', 'document', 'window', outputFiles[0].text)(
    runtime, runtime.exports, require, document, { innerWidth: 1280, innerHeight: 960 },
  );
  const panel = runtime.exports.renderCalendarCard({ '2025-12-31': 2, '2026-01-01': 8 }, '次复习', '2026-01-01');
  const prev = panel.all().find(node => node.textContent === '◀');
  const next = panel.all().find(node => node.textContent === '▶');
  const year = panel.all().find(node => node.className === 'stats-calendar-year');
  function check(day, count) {
    assert.equal(year.textContent, day.slice(0, 4));
    assert.equal(prev.disabled, year.textContent === '2025');
    assert.equal(next.disabled, year.textContent === '2026');
    const cells = panel.all().filter(node => node['data-day']);
    assert.ok(cells.every(node => node['data-day'].startsWith(year.textContent)));
    const cell = cells.find(node => node['data-day'] === day);
    cell.mousemove({ clientX: 80, clientY: 90 });
    assert.equal(document.body.children.length, 1);
    const tip = document.body.children[0];
    assert.equal(tip['is-visible'], true);
    assert.deepEqual(tip.children.map(line => line.textContent), [day + ' · ' + new Date(day+'T12:00:00').toLocaleDateString('zh-CN',{weekday:'long'}), count + ' 次复习', ...(day > '2026-01-01' ? ['尚未到来'] : [])]);
    cell.mouseleave();
    assert.equal(tip['is-visible'], false);
  }
  check('2026-01-01', 8);
  check('2026-12-31', 0);
  prev.onclick();
  check('2025-12-31', 2);
  check('2025-12-30', 0);
  next.onclick();
  check('2026-01-01', 8);
});
