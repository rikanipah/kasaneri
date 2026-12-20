/** 管理各工作区的本机功能栏顺序和设置页拖动交互。 */
import { t } from '../core/i18n';
import { icon } from './primitives';

type Area = 'main' | 'review' | 'system';
const key = (area: Area) => 'action-rail-order:' + area;
let current: Area = 'main';

function defaults(area: Area) {
  const buttons = ['toggle-directory'];
  if (area !== 'main') buttons.push('return-todo');
  if (area !== 'system') buttons.push('toggle-review');
  if (area === 'main') buttons.push('toggle-reading', 'open-diary', 'open-system');
  buttons.push('open-browser');
  if (area === 'main') buttons.push('new-window');
  if (area === 'review') buttons.push('open-add-card');
  buttons.push(
    area === 'system' ? 'open-graph' : 'open-statistics',
    'open-trash',
    'open-shortcuts',
    'sync-indicator',
    'open-settings',
  );
  return buttons;
}

function order(area: Area) {
  const ids = defaults(area);
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key(area)) || '[]');
    if (Array.isArray(saved)) return [...new Set([...saved.filter(id => ids.includes(id)), ...ids])] as string[];
  } catch {}
  return ids;
}

function apply() {
  const rail = document.getElementById('action-rail');
  if (!rail) return;
  for (const id of order(current)) {
    const button = document.getElementById(id);
    if (button?.parentElement === rail) rail.append(button);
  }
}

export function mountRailOrder(area: Area) {
  current = area;
  apply();
  window.addEventListener('storage', event => {
    if (event.key === key(area)) apply();
  });
}

export function renderRailSettings(host: HTMLElement) {
  const descriptions: Record<string, string> = {
    'toggle-directory': t('待办树 / 复习树 / 体系树 · 展开或收起右侧树面板'),
    'toggle-reading': t('待办 · 按优先级阅读主题与提取'),
    'open-diary': t('日记 · 打开或新建今天的主题卡'),
    'open-system': t('进入体系区 · 打开独立体系窗口整理提取卡'),
    'return-todo': t('返回待办区 · 回到主窗口并聚焦当前卡片'),
    'open-browser': t('浏览卡片 · 打开当前分区对应的浏览窗口（待办 / 复习 / 体系）'),
    'open-add-card': t('添加卡片 · 在复习区直接向指定牌组添加卡片'),
    'open-shortcuts': t('快捷键 · 修改操作组合键'),
    'open-settings': t('设置 · 外观、默认复习与待办设置'),
    'open-statistics': t('统计'),
    'new-window': t('新窗口'),
    'open-graph': t('体系图谱'),
    'open-trash': t('垃圾桶'),
    'sync-indicator': t('同步管理'),
  };
  const controls = document.createElement('div');
  controls.className = 'snapshot-toolbar';
  const picker = document.createElement('select');
  picker.setAttribute('aria-label', t('功能栏'));
  picker.add(new Option(t('待办区'), 'main'));
  picker.add(new Option(t('复习区'), 'review'));
  picker.add(new Option(t('体系区'), 'system'));
  picker.value = current;
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.textContent = t('恢复默认顺序');
  controls.append(picker, reset);
  const hint = document.createElement('p');
  hint.className = 'preference-hint';
  hint.textContent = t('拖动调整顺序，或按 Alt + ↑ / ↓ 移动。');
  const list = document.createElement('div');
  host.append(controls, hint, list);
  function render() {
    const area = picker.value as Area;
    const ids = order(area);
    let dragging: HTMLElement | null = null;
    list.replaceChildren();
    function move(row: HTMLElement, target: HTMLElement, after: boolean) {
      if (row === target) return;
      if (after) target.after(row);
      else target.before(row);
      localStorage.setItem(key(area), JSON.stringify(Array.from(list.children, child => child.id.slice(5))));
      apply();
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest' });
    }
    reset.onclick = () => {
      localStorage.removeItem(key(area));
      apply();
      render();
    };
    for (const id of ids) {
      const row = document.createElement('div');
      row.id = 'sort-' + id;
      row.tabIndex = 0;
      row.draggable = true;
      row.className = 'function-description sortable-action';
      const graphic = document.createElement('span');
      if (id === 'toggle-review') {
        graphic.innerHTML = icon(area === 'review' ? 'play' : 'graduation-cap');
        descriptions[id] =
          area === 'review'
            ? t('开始复习 · 在复习区启动或退出当前牌组 FSRS 复习')
            : t('进入复习区 · 打开独立复习窗口管理牌组与 FSRS 复习');
      } else {
        const svg = document.querySelector('#' + id + ' svg')?.cloneNode(true);
        if (svg) graphic.append(svg);
      }
      row.append(graphic, descriptions[id]);
      row.ondragstart = event => {
        dragging = row;
        event.dataTransfer!.effectAllowed = 'move';
        event.dataTransfer!.setData('text/plain', id);
      };
      const clear = () => {
        delete row.dataset.insert;
      };
      row.ondragover = event => {
        if (!dragging || dragging === row) return;
        event.preventDefault();
        row.dataset.insert =
          event.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2 ? 'before' : 'after';
      };
      row.ondragleave = clear;
      row.ondrop = event => {
        if (!dragging) return;
        event.preventDefault();
        move(dragging, row, row.dataset.insert === 'after');
        clear();
      };
      row.ondragend = () => {
        dragging = null;
        for (const item of list.querySelectorAll('[data-insert]')) item.removeAttribute('data-insert');
      };
      row.onkeydown = event => {
        if (!event.altKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const down = event.key === 'ArrowDown';
        const target = down ? row.nextElementSibling : row.previousElementSibling;
        if (target instanceof HTMLElement) move(row, target, down);
      };
      list.append(row);
    }
  }
  picker.onchange = render;
  render();
}
