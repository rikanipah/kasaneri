/** 顶栏多资料库切换器：展示当前库并支持切换、新建、重命名与删除其他资料库。 */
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
  enabled: boolean;
}

export function mountLibrarySwitcher(deps: LibrarySwitcherDeps): void {
  const { button, menu, ask, save, message, enabled } = deps;
  if (!enabled) {
    button.hidden = true;
    return;
  }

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
    label.textContent = active.name;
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

  const openMenu = async () => {
    await refresh();
    if (!registry) return;
    const current = registry;
    const active = current.libraries.find(item => item.id === current.activeId) ?? current.libraries[0];
    menu.replaceChildren();
    menu.classList.remove('has-tones');

    const title = document.createElement('div');
    title.className = 'context-menu-title';
    title.textContent = t('资料库');
    menu.append(title);

    for (const entry of current.libraries) {
      const isCurrent = entry.id === current.activeId;
      addItem(
        entry.name,
        () => {
          if (isCurrent) return;
          void (async () => {
            try {
              await save();
              await window.reading.librariesSwitch(entry.id);
            } catch (error) {
              message(error instanceof Error ? error.message : String(error));
            }
          })();
        },
        { active: isCurrent },
      );
    }

    menu.append(document.createElement('hr'));

    addItem(t('新建资料库…'), () => {
      if (creating) return;
      creating = true;
      void (async () => {
        try {
          const name = await ask(t('新建资料库（英文目录名，如 Study-01）'), '');
          if (!name?.trim()) return;
          await save();
          const { registry: next, created, cancelled } = await window.reading.librariesCreate(name.trim(), '__pick__');
          if (cancelled || !created) return;
          registry = next;
          renderButton();
          await save();
          await window.reading.librariesSwitch(created.id);
        } catch (error) {
          message(error instanceof Error ? error.message : String(error));
        } finally {
          creating = false;
        }
      })();
    });

    addItem(t('打开已有资料库文件夹…'), () => {
      void (async () => {
        try {
          const res = await window.reading.librariesOpenFolder();
          if (!res.ok || !res.entry) return;
          registry = res.registry ?? registry;
          renderButton();
          await save();
          await window.reading.librariesSwitch(res.entry.id);
        } catch (error) {
          message(error instanceof Error ? error.message : String(error));
        }
      })();
    });

    if (active && active.layout !== 'named') {
      addItem(t('旧库迁移预览'), () => {
        void (async () => {
          const name = await ask(t('旧库迁移预览'), active.id === 'default' ? 'total' : active.id);
          if (!name) return;
          await window.reading.librariesPreview(active.id, name);
        })().catch(error => message(String(error)));
      });
    } else if (active) {
      addItem(t('重命名当前资料库…'), () => {
        void (async () => {
          const name = await ask(t('重命名资料库'), active.name);
          if (!name?.trim() || name.trim() === active.name) return;
          try {
            await save();
            const { registry: next } = await window.reading.librariesRename(active.id, name.trim());
            registry = next;
            renderButton();
          } catch (error) {
            message(error instanceof Error ? error.message : String(error));
          }
        })();
      });
    }

    menu.append(document.createElement('hr'));

    addItem(t('导出当前资料库…'), () => {
      void (async () => {
        try {
          await save();
          const res = await window.reading.librariesExport();
          if (res.ok && res.path) message(t('已导出资料库至：{0}', res.path));
        } catch (error) {
          message(error instanceof Error ? error.message : String(error));
        }
      })();
    });

    const otherLibraries = current.libraries.filter(entry => entry.id !== current.activeId);
    if (otherLibraries.length) {
      addItem(t('导出到其他资料库…'), () => {
        menu.replaceChildren();
        const subTitle = document.createElement('div');
        subTitle.className = 'context-menu-title';
        subTitle.textContent = t('选择目标资料库');
        menu.append(subTitle);
        for (const entry of otherLibraries) {
          addItem(entry.name, () => {
            void (async () => {
              try {
                await save();
                const res = await window.reading.librariesExportToLibrary(entry.id);
                if (res.ok) {
                  message(
                    t(
                      '已将当前资料库导出至「{0}」的文件夹「{1}」（{2} 张卡片、{3} 个文件夹、{4} 个附件）。',
                      res.targetName,
                      res.report.folderTitle,
                      res.report.cards,
                      res.report.folders,
                      res.report.assets,
                    ),
                  );
                }
              } catch (error) {
                message(error instanceof Error ? error.message : String(error));
              }
            })();
          });
        }
        const rect = button.getBoundingClientRect();
        positionMenu(menu, new MouseEvent('click', { clientX: rect.left, clientY: rect.bottom + 2 }));
      });
    }

    addItem(t('导入为独立新库…'), () => {
      void (async () => {
        try {
          const res = await window.reading.librariesImportNew();
          if (!res.ok || !res.created) return;
          registry = res.registry ?? registry;
          renderButton();
          await save();
          await window.reading.librariesSwitch(res.created.id);
        } catch (error) {
          message(error instanceof Error ? error.message : String(error));
        }
      })();
    });

    addItem(t('直接导入到当前库…'), () => {
      void (async () => {
        try {
          await save();
          const res = await window.reading.librariesImportMerge();
          if (res.ok && res.report) {
            message(
              t(
                '已导入至文件夹「{0}」（{1} 张卡片、{2} 个文件夹、{3} 个附件）。',
                res.report.folderTitle,
                res.report.cards,
                res.report.folders,
                res.report.assets,
              ),
            );
          }
        } catch (error) {
          message(error instanceof Error ? error.message : String(error));
        }
      })();
    });

    const others = current.libraries.filter(
      entry => entry.id !== current.activeId && (entry.id !== 'default' || entry.layout === 'named'),
    );
    const showChoices = (heading: string, populate: () => void) => {
      menu.replaceChildren();
      const title = document.createElement('div');
      title.className = 'context-menu-title';
      title.textContent = heading;
      menu.append(title);
      populate();
      const rect = button.getBoundingClientRect();
      button.setAttribute('aria-expanded', 'true');
      positionMenu(menu, new MouseEvent('click', { clientX: rect.left, clientY: rect.bottom + 2 }));
    };
    if (others.length)
      addItem(t('管理其他资料库…'), () =>
        showChoices(t('选择资料库'), () => {
          for (const entry of others)
            addItem(entry.name, () =>
              showChoices(entry.name, () => {
                const confirm = async (mode: 'detach' | 'delete') => {
                  const erase = mode === 'delete';
                  const label = erase ? t('彻底删除资料库') : t('从列表移除');
                  const detail = erase
                    ? t('彻底删除本机资料库「{0}」的卡片、历史、附件和同步记录？独立备份会保留。此操作不可撤销。', entry.name)
                    : t('从本机列表移除「{0}」？所有文件都会保留，以后可以重新打开。', entry.name);
                  if (
                    (await ask(label, '', entry.path ? detail + '\n' + entry.path : detail, {
                      acceptLabel: erase ? t('彻底删除') : label,
                    })) === null
                  )
                    return;
                  try {
                    registry = await window.reading.librariesRemove(entry.id, mode, entry.sharedId, entry.path);
                    renderButton();
                    message(
                      erase
                        ? t('已删除资料库「{0}」。', entry.name)
                        : t('已从列表移除「{0}」，文件已保留。', entry.name),
                    );
                  } catch (error) {
                    await refresh();
                    message(error instanceof Error ? error.message : String(error));
                  }
                };
                addItem(t('从列表移除'), () => void confirm('detach'));
                if (entry.layout === 'named')
                  addItem(t('彻底删除资料库'), () => void confirm('delete'), { danger: true });
              }),
            );
        }),
      );

    const rect = button.getBoundingClientRect();
    button.setAttribute('aria-expanded', 'true');
    positionMenu(menu, new MouseEvent('click', { clientX: rect.left, clientY: rect.bottom + 2 }));
  };

  button.onclick = () => {
    void openMenu();
  };

  void refresh();
}
