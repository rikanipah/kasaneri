import { t } from '../../core/i18n';
import { registerContextMenuArranger } from '../primitives';

// The existing labels are also persisted menu IDs. Translate at display time.
const common = ['修改显示名', '移至…'];
const createCards = ['新建提取', '新建检测卡'];
const oldCardCreateItems = ['新建主题卡片', '新建检测卡片', '新建提取卡片'];
const createCardGroup = '新建…卡片';
const tools = ['运行启动命令', '设置启动命令…', '内嵌终端'];
const burial = '搁置／取消搁置';
const review = ['卡片信息', '记录一次遗忘', '重置卡片待办数据…', '重置卡片复习数据…', '归零卡片所有算法历史…'];
const folders = [
  ...common,
  '新建子文件夹',
  '新建主题',
  ...createCards,
  '牌组统计',
  '设置',
  '仅删除文件夹',
  '删除整个文件夹',
];
const cards = (kind: string) => [
  ...common,
  createCardGroup,
  '转换为…',
  '添加先修卡片',
  '添加关联卡片',
  ...(kind === '检测卡' ? review : ['卡片信息', '重置卡片待办数据…']),
  ...tools,
  ...(kind === '检测卡' ? ['加入／暂停复习'] : []),
  burial,
  '仅删除此卡',
  '删除全部卡片',
];

export const contextMenus = {
  blank: ['待办树空白处', '右键待办树里没有文件夹或卡片的地方。', ['新建文件夹']],
  folder: ['待办树文件夹', '右键待办树中的文件夹或牌组。', folders],
  topic: ['待办树主题', '右键待办树中的主题。', cards('主题')],
  material: ['待办树提取', '右键待办树中的提取卡片。', cards('提取')],
  cloze: ['待办树检测卡', '右键待办树中的检测卡，包含记录遗忘和重置记忆。', cards('检测卡')],
  browser: [
    '浏览卡片',
    '右键浏览表格中的卡片。选项随卡片类型变化。',
    [...new Set([...cards('检测卡'), ...cards('主题'), '冲突文件…', '恢复卡片'])],
  ],
  selection: ['多选', '待办树里选中多张卡片后右键。', ['待办评价', '移至…', '删除所有卡片']],
  relation: [
    '关联树',
    '右键关联树中的检测卡或关联卡片。',
    ['打开', '在待办树中聚焦', '卡片信息', '添加先修卡片', '定向直属卡片', '添加关联卡片', '转换为…', '仅移除当前关联'],
  ],
  editor: ['正文或答案', '在可编辑的正文或答案区域右键。', ['粘贴', '插入附件…', '插入外部文件链接…']],
  image: [
    '正文图片',
    '在可编辑的库内图片上右键。',
    [
      '打开原图',
      '复制图片',
      '复制音频',
      '剪切音频',
      '在系统文件管理器中打开',
      '图片遮挡…',
      '移除图片引用',
      '从正文移除附件',
    ],
  ],
} satisfies Record<string, [string, string, string[]]>;

type MenuKind = keyof typeof contextMenus;
type Layout = { order: string[]; hidden: string[] };
let layouts: Partial<Record<MenuKind, Layout>> = {};
export async function loadContextMenus() {
  layouts = (await window.reading.request<typeof layouts>('settingGet', { key: 'contextMenuLayouts' })) || {};
}

function layout(kind: MenuKind): Layout {
  const defaults = contextMenus[kind][2],
    saved = layouts[kind];
  const groupedCreate = defaults.includes(createCardGroup);

  const currentId = (id: string) => {
    if (id === '清除卡片算法数据…') return '归零卡片所有算法历史…';
    if (id === '重置待办数据…') return '重置卡片待办数据…';
    if (id === '搁置／恢复待办') return burial;
    if (id === '新建关联卡片') return '添加关联卡片';
    if (kind === 'relation' && id === '定向关联卡片') return '定向直属卡片';
    if (kind === 'folder' && id === '复习设置') return '设置';
    if (kind === 'folder' && id === '删除文件夹') return '删除整个文件夹';
    return groupedCreate && oldCardCreateItems.includes(id) ? createCardGroup : id;
  };
  const order = Array.isArray(saved?.order) ? saved.order.map(currentId).filter(id => defaults.includes(id)) : [];

  const merged = [...new Set(order)];
  defaults.forEach((id, index) => {
    if (merged.includes(id)) return;
    const next = defaults.slice(index + 1).find(candidate => merged.includes(candidate));
    if (next) merged.splice(merged.indexOf(next), 0, id);
    else merged.push(id);
  });
  const hidden = Array.isArray(saved?.hidden) ? saved.hidden : [];
  const hiddenItems = hidden.filter(id => !groupedCreate || !oldCardCreateItems.includes(id)).map(currentId);
  if (groupedCreate && oldCardCreateItems.every(id => hidden.includes(id))) hiddenItems.push(createCardGroup);
  return { order: merged, hidden: hiddenItems };
}

export function arrangeContextMenu(menu: HTMLElement, kind: MenuKind): boolean {
  if (!layouts[kind]) return !!menu.querySelector('button:not([hidden])');
  const { order, hidden } = layout(kind);
  const buttons = [...menu.querySelectorAll('button')];
  const byId = new Map(buttons.map(button => [button.dataset.action, button]));
  for (const id of order) {
    const button = byId.get(id);
    if (!button) continue;
    if (hidden.includes(id)) button.remove();
    else menu.append(button);
  }
  menu.querySelectorAll('hr').forEach(rule => rule.remove());
  return !!menu.querySelector('button:not([hidden])');
}

registerContextMenuArranger(arrangeContextMenu as (menu: HTMLElement, kind: string) => boolean);

export function contextMenuPreferences(): HTMLElement {
  const host = document.createElement('section');
  const choice = document.createElement('select');
  choice.setAttribute('aria-label', t('右键菜单场景'));
  const description = document.createElement('p');
  description.className = 'preference-hint';
  const rows = document.createElement('div');
  const feedback = document.createElement('p');
  feedback.className = 'preference-error';
  feedback.setAttribute('role', 'status');
  for (const [id, [label]] of Object.entries(contextMenus)) choice.add(new Option(t(label), id));
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.textContent = t('恢复此菜单默认');
  const toolbar = document.createElement('div');
  toolbar.className = 'preference-optimize';
  toolbar.append(choice, reset);
  host.append(toolbar, description, rows, feedback);
  const save = async (kind: MenuKind, value?: Layout) => {
    const old = layouts;
    layouts = { ...layouts, [kind]: value };
    render();
    try {
      await window.reading.request('settingSet', { key: 'contextMenuLayouts', value: layouts });
      feedback.textContent = '';
    } catch (error) {
      layouts = old;
      render();
      feedback.textContent = String(error);
    }
  };
  const render = () => {
    const kind = choice.value as MenuKind;
    const { order, hidden } = layout(kind);
    description.textContent = t(contextMenus[kind][1]) + t(' 勾选可将选项加回菜单。仅在适用时显示。');
    rows.replaceChildren();
    order.forEach((id, index) => {
      const row = document.createElement('div');
      row.className = 'setting-row';
      const label = document.createElement('label'),
        check = document.createElement('input');
      check.type = 'checkbox';
      check.checked = !hidden.includes(id);
      check.onchange = () =>
        void save(kind, { order, hidden: check.checked ? hidden.filter(key => key !== id) : [...hidden, id] });
      const caption = id === burial ? t('搁置') + ' / ' + t('取消搁置') : t(id);
      label.append(check, ' ' + caption);
      const controls = document.createElement('div');
      controls.className = 'context-order-buttons';
      for (const [direction, text] of [
        [-1, t('上移')],
        [1, t('下移')],
      ] as const) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = text;
        button.setAttribute('aria-label', text + ' ' + caption);
        button.disabled = index + direction < 0 || index + direction >= order.length;
        button.onclick = () => {
          const next = [...order];
          [next[index], next[index + direction]] = [next[index + direction]!, next[index]!];
          void save(kind, { order: next, hidden });
        };
        controls.append(button);
      }
      row.append(label, controls);
      rows.append(row);
    });
  };
  choice.onchange = render;
  reset.onclick = () => void save(choice.value as MenuKind);
  render();
  return host;
}
