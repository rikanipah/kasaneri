/** 管理本机资料库列表。目录操作与工作区切换由主进程分别校验。 */
import { setIcon } from '../ui/primitives';
import { ipcRenderer } from 'electron';
import { getLocale, t } from '../core/i18n';
import type { LibraryEntry } from '../core/model';

type Row = LibraryEntry & { location: string };
function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}
function button(title: string, run: () => void) {
  const el = node('button', title);
  el.type = 'button';
  el.onclick = run;
  return el;
}

export function mountChooser() {
  document.documentElement.lang = getLocale();
  document.title = t('管理资料库');
  const bar = node('header');
  bar.append(node('h1', document.title));
  for (const [action, icon, label] of [
    ['minimize', 'minus', t('最小化')],
    ['maximize', 'maximize-2', t('最大化或还原')],
    ['close', 'x', t('关闭')],
  ] as const) {
    const control = button('', () => ipcRenderer.send('manager:window', action));
    control.dataset.action = action;
    control.title = label;
    control.setAttribute('aria-label', label);
    setIcon(control, icon);
    bar.append(control);
  }
  const main = document.querySelector('main')!;
  main.className = 'chooser';
  const list = node('section');
  const actions = node('aside');
  const error = node('p');
  error.id = 'error';
  error.setAttribute('role', 'alert');
  let busy = false;

  async function run(action: string, entry?: Row, label?: string) {
    if (busy) return;
    main.inert = busy = true;
    error.textContent = '';
    try {
      await ipcRenderer.invoke('manager:action', action, entry, label);
      await refresh(entry?.id);
    } catch (reason) {
      error.textContent = String(reason).split('Error: ').pop() || String(reason);
    } finally {
      main.inert = busy = false;
      list.querySelector<HTMLButtonElement>('[data-focus]')?.focus();
    }
  }

  function card(entry: Row, active: boolean) {
    const row = node('article');
    const title = entry.displayName || entry.name;
    const open = button(title, () => (active ? window.close() : void run('switch', entry)));
    open.className = 'open';
    if (active) open.setAttribute('aria-current', 'true');
    const mode = entry.syncEnabled === false ? t('已停用同步') : t('已启用同步');
    const path = entry.location;
    const split = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
    const parent = path.slice(0, split);
    const showParent = path.slice(split + 1) === title && parent && !parent.endsWith(':');
    open.append(node('p', showParent ? parent : path));
    open.title = path;
    const more = node('details');
    const summary = node('summary', '⋮');
    summary.setAttribute('aria-label', title + ' · ' + t('管理资料库…'));
    const controls = node('div');
    const command = (title: string, action: string) => button(title, () => void run(action, entry));
    const rename = node('form');
    rename.hidden = true;
    rename.className = 'location';
    const name = node('input');
    name.value = title;
    name.maxLength = 80;
    name.setAttribute('aria-label', t('显示名称（可选，支持中文）'));
    const save = node('button', t('保存'));
    save.type = 'submit';
    rename.onsubmit = event => {
      event.preventDefault();
      void run('rename', entry, name.value.trim());
    };
    rename.append(name, save);
    const copy = button(t('复制标识'), async () => {
      try {
        await navigator.clipboard.writeText(entry.sharedId);
        copy.textContent = t('已复制');
      } catch {
        copy.textContent = t('复制失败');
      }
    });
    controls.append(
      copy,
      button(t('重命名资料库'), () => {
        rename.hidden = false;
        name.select();
      }),
      command(t('在文件管理器中显示'), 'show'),
      command(t('同步管理'), 'sync'),
    );
    if (active) {
      controls.append(
        command(t('导出当前资料库…'), 'export'),
        command(t('快照与回收站'), 'backup'),
        command(t('直接导入到当前库…'), 'merge'),
      );
      if (entry.layout !== 'named') controls.append(command(t('旧库迁移预览'), 'preview'));
    } else {
      controls.append(command(t('将当前库导出到此库…'), 'exportTo'));
      if (entry.layout === 'named' && entry.id !== 'default') controls.append(command(t('移动资料库…'), 'move'));
      if (entry.id !== 'default' || entry.layout === 'named') controls.append(command(t('从列表移除'), 'detach'));
    }
    more.name = 'library-options';
    more.append(
      summary,
      node('p', (active ? t('当前库') + ' · ' : '') + mode),
      node('p', entry.sharedId),
      controls,
      rename,
    );
    if (!active && entry.layout === 'named') {
      const danger = node('details');
      danger.append(node('summary', t('危险操作')), command(t('彻底删除资料库'), 'delete'));
      more.append(danger);
    }
    row.append(open, more);
    return row;
  }
  async function refresh(focus?: string) {
    const registry: { activeId: string; libraries: Row[] } = await ipcRenderer.invoke('manager:list');
    list.replaceChildren(
      ...registry.libraries.map(entry => {
        const row = card(entry, entry.id === registry.activeId);
        if (entry.id === (focus ?? registry.activeId)) row.querySelector('button')!.dataset.focus = 'true';
        return row;
      }),
    );
  }
  function option(title: string, hint: string, label: string, action: string) {
    const row = node('div');
    const description = node('div', title);
    description.append(node('p', hint));
    row.append(
      description,
      button(label, () => void run(action)),
    );
    return row;
  }
  const panel = node('div');
  panel.className = 'library-actions';
  panel.append(
    option(t('新建资料库'), t('在指定文件夹中创建新资料库。'), t('创建'), 'create'),
    option(t('打开本地资料库'), t('选择已有资料库所在的文件夹。'), t('打开'), 'open'),
    option(t('导入为独立新库'), t('从 .kasaneri 文件导入，不合并到当前库。'), t('导入'), 'import'),
  );
  actions.append(panel, error);
  main.replaceChildren(bar, list, actions);
  document.addEventListener('keydown', event => {
    if (!busy && event.key === 'Escape') window.close();
  });
  void refresh()
    .then(() => list.querySelector<HTMLButtonElement>('[data-focus]')?.focus())
    .catch(reason => {
      error.textContent = String(reason);
    });
}
