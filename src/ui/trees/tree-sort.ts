/** 复习、体系、记忆树各自保存本机显示顺序，切换排序不改变树中关系。 */
import { t } from '../../core/i18n';
import { setIcon } from '../primitives';

const orders = {
  review: ['name', 'nameDesc', 'created', 'createdAsc', 'due', 'dueDesc'],
  system: ['name', 'nameDesc', 'created', 'createdAsc', 'manual'],
  memory: ['name', 'nameDesc', 'relation', 'relationAsc'],
} as const;

type TreeKind = keyof typeof orders;
export type TreeOrder = (typeof orders)[TreeKind][number];

export function mountTreeSort(pane: HTMLElement, kind: TreeKind, change: (order: TreeOrder) => void) {
  const labels = {
    name: t('名称 (A–Z)'),
    nameDesc: t('名称 (Z–A)'),
    created: t('创建时间（从新到旧）'),
    createdAsc: t('创建时间（从旧到新）'),
    due: t('到期时间（从早到晚）'),
    dueDesc: t('到期时间（从晚到早）'),
    manual: t('手动排序'),
    relation: t('关系建立时间（从新到旧）'),
    relationAsc: t('关系建立时间（从旧到新）'),
  };
  const modes: readonly TreeOrder[] = orders[kind];
  const key = 'ir.treeOrder.' + kind;
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'tree-sort-button';
  setIcon(trigger, 'tree-sort');
  const menu = document.createElement('div');
  menu.className = 'tree-popup tree-sort-options';
  menu.id = kind + '-tree-sort';
  menu.popover = 'auto';
  menu.setAttribute('role', 'group');
  menu.setAttribute('aria-label', t('排序'));
  pane.querySelector('.tree-actions')!.append(trigger);
  pane.append(menu);
  trigger.popoverTargetElement = menu;
  const buttons = modes.map(order => {
    const option = document.createElement('button');
    option.type = 'button';
    option.dataset.order = order;
    option.textContent = labels[order];
    if (order === 'created' || order === 'due' || order === 'relation' || order === 'manual') {
      const line = document.createElement('hr');
      menu.append(line);
    }
    const mark = document.createElement('span');
    setIcon(mark, 'check');
    option.append(mark);
    option.onclick = () => {
      menu.hidePopover();
      trigger.focus();
      apply(order);
      try {
        localStorage.setItem(key, order);
      } catch {
        // 本机存储不可用时，本窗口仍可切换排序。
      }
    };
    menu.append(option);
    return option;
  });

  function apply(value: string | null) {
    const order = modes.find(mode => mode === value) ?? 'name';
    trigger.title = t('排序') + ' · ' + labels[order];
    trigger.setAttribute('aria-label', trigger.title);
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.order === order));
    change(order);
  }
  let saved = null;
  try {
    saved = localStorage.getItem(key);
  } catch {
    // 使用默认名称顺序。
  }
  apply(saved);
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
}
