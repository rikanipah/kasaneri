/** 顶栏多资料库切换器：快速切换和管理窗口返回动作。 */
import { t } from '../../core/i18n';
import type { LibraryRegistry } from '../../core/model';
import type { AskFn } from '../primitives';
import { icon, positionMenu } from '../primitives';

export interface LibrarySwitcherDeps {
  button: HTMLButtonElement;
  menu: HTMLElement;
  ask: AskFn;
  save: () => Promise<void>;
  message: (text: string) => void;
  openBackup: () => Promise<void>;
}

export function mountLibrarySwitcher(deps: LibrarySwitcherDeps) {
  const { button, menu, ask, save, message } = deps;

  let registry: LibraryRegistry | null = null;
  let creating = false;

  const renderButton = () => {
    if (!registry) return;
    const active = registry.libraries.find(item => item.id === registry!.activeId) ?? registry.libraries[0];
    if (!active) return;
    button.replaceChildren();
    const glyph = document.createElement('span');
    glyph.className = 'library-switcher-glyph';
    glyph.innerHTML = icon('chevrons-out');
    const label = document.createElement('span');
    label.className = 'library-switcher-name';
    label.textContent = active.displayName || active.name;
    document.title = label.textContent + ' · Kasaneri';
    button.append(glyph, label);
    button.hidden = false;
  };

  const refresh = async () => {
    try {
      registry = await window.reading.librariesList();
      renderButton();
    } catch {}
  };

  const addItem = (label: string, onClick: () => void, options?: { active?: boolean; danger?: boolean }) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.setAttribute('role', 'menuitem');
    item.textContent = options?.active ? `✓ ${label}` : label;
    if (options?.active) item.classList.add('is-active');
    if (options?.danger) item.classList.add('danger');
    item.onmousedown = event => event.preventDefault();
    item.onclick = () => {
      menu.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      onClick();
    };
    menu.append(item);
  };

  const openManager = async () => {
    if (creating) return;
    creating = true;
    try {
      await save();
      const intent = await window.reading.manageLibraries();
      await refresh();
      if (!intent || !registry) return;
      const active = registry.libraries.find(l => l.id === registry!.activeId);
      switch (intent.action) {
        case 'openWindow':
          await window.reading.openLibraryWindow(intent.id);
          break;
        case 'switch':
          if (intent.id !== registry.activeId) {
            await save();
            await window.reading.librariesSwitch(intent.id);
          }
          break;
        case 'sync':
          await window.reading.openSyncWindow();
          break;
        case 'backup':
          await deps.openBackup();
          break;
        case 'preview': {
          if (!active) return;
          const name = await ask(t('旧库迁移预览'), active.id === 'default' ? 'total' : active.id);
          if (name) await window.reading.librariesPreview(active.id, name);
          break;
        }
        case 'detach':
        case 'delete': {
          const entry = registry.libraries.find(
            l => l.id === intent.id && l.sharedId === intent.sharedId && l.path === intent.path,
          );
          if (!entry) return;
          const name = entry.displayName || entry.name;
          const erase = intent.action === 'delete';
          const label = erase ? t('彻底删除资料库') : t('从列表移除');
          const detail = erase
            ? t('彻底删除本机资料库「{0}」的卡片、历史、附件和同步记录？独立备份会保留。此操作不可撤销。', name)
            : t('从本机列表移除「{0}」？所有文件都会保留，以后可以重新打开。', name);
          if (
            (await ask(label, '', entry.path ? detail + '\n' + entry.path : detail, {
              acceptLabel: erase ? t('彻底删除') : label,
            })) === null
          )
            return;
          await window.reading.librariesRemove(entry.id, intent.action, entry.sharedId, entry.path);
          await refresh();
          message(erase ? t('已删除资料库「{0}」。', name) : t('已从列表移除「{0}」，文件已保留。', name));
          break;
        }
        case 'export': {
          await save();
          const { result } = await window.reading.backupNow();
          if (result.ok && result.path) message(t('已导出资料库至：{0}', result.path));
          break;
        }
        case 'exportTo': {
          await save();
          const result = await window.reading.librariesExportToLibrary(intent.id);
          if (result.ok) {
            const { folderTitle, cards, folders, assets } = result.report;
            message(
              t(
                '已将当前资料库导出至「{0}」的文件夹「{1}」（{2} 张卡片、{3} 个文件夹、{4} 个附件）。',
                result.targetName,
                folderTitle,
                cards,
                folders,
                assets,
              ),
            );
          }
          break;
        }
        case 'import': {
          const result = await window.reading.librariesImportNew();
          if (!result.ok || !result.created) return;
          await refresh();
          await save();
          await window.reading.librariesSwitch(result.created.id);
          break;
        }
        case 'merge': {
          await save();
          const result = await window.reading.librariesImportMerge();
          if (result.ok && result.report) {
            const { folderTitle, cards, folders, assets } = result.report;
            message(
              t('已导入至文件夹「{0}」（{1} 张卡片、{2} 个文件夹、{3} 个附件）。', folderTitle, cards, folders, assets),
            );
          }
        }
      }
    } catch (error) {
      message(error instanceof Error ? error.message : String(error));
    } finally {
      creating = false;
    }
  };

  const openMenu = async () => {
    await refresh();
    if (!registry) return;
    const current = registry;
    menu.replaceChildren();
    menu.classList.remove('has-tones');

    const title = document.createElement('div');
    title.className = 'context-menu-title';
    title.textContent = t('资料库');
    menu.append(title);

    const names = new Map<string, number>();
    for (const entry of current.libraries) {
      const title = entry.displayName || entry.name;
      names.set(title, (names.get(title) ?? 0) + 1);
    }
    for (const entry of current.libraries) {
      const title = entry.displayName || entry.name;
      const isCurrent = entry.id === current.activeId;
      addItem(
        names.get(title)! > 1 ? title + ' · ' + (entry.path || entry.id) : title,
        () => {
          if (isCurrent) return;
          void (async () => {
            try {
              await save();
              await window.reading.openLibraryWindow(entry.id);
            } catch (error) {
              message(error instanceof Error ? error.message : String(error));
            }
          })();
        },
        { active: isCurrent },
      );
    }

    menu.append(document.createElement('hr'));

    addItem(t('管理资料库…'), () => void openManager());
    const rect = button.getBoundingClientRect();
    button.setAttribute('aria-expanded', 'true');
    positionMenu(menu, new MouseEvent('click', { clientX: rect.left, clientY: rect.bottom + 2 }));
  };

  button.onclick = () => {
    void openMenu();
  };

  void refresh();
  return openManager;
}
