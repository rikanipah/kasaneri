/** 渲染复习区与体系区树节点的右键菜单。 */
import { t } from '../../core/i18n';

export type ZoneMenuItem = [string, () => void, boolean?] | [string, Array<[string, () => void, boolean?]>];

export function showZoneMenu(
  event: MouseEvent,
  position: (menu: HTMLElement, event: MouseEvent) => void,
  items: ZoneMenuItem[],
): void {
  const menu = document.getElementById('context-menu')!;
  const render = (entries: ZoneMenuItem[]) => {
    menu.replaceChildren();
    for (const entry of entries) {
      const [label, action, danger] = entry;
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.action = label;
      button.setAttribute('role', 'menuitem');
      button.textContent = t(label);
      if (Array.isArray(action)) {
        button.setAttribute('aria-haspopup', 'menu');
        button.onclick = () => {
          render(action);
        };
      } else {
        if (danger) button.classList.add('danger');
        button.onclick = () => {
          menu.hidden = true;
          action();
        };
      }
      menu.append(button);
    }
    if (entries.length) position(menu, event);
    else menu.hidden = true;
  };
  render(items);
}
