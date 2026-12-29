/** 定位和显示上下文菜单，统一菜单语义样式。 */
import { isProtectedTodoFolder } from '../../core/default-containers';
import { t } from '../../core/i18n';
import type { TreeNode } from '../../core/model';
import { resolveEnrollmentMemory } from './enroll-choice';
import { applyMenuTone, markMenuTones, type MenuTone } from './menu-tones';
import {
  arrangeContextMenu,
  canGradeTreeReading,
  treeReadingButtons,
  menuElement,
  positionMenu,
  registerContextMenuArranger,
  showBrowserTrashContext,
  type CardFlags,
  type ContextMenuDeps,
} from './context-menu-types';

export {
  canGradeTreeReading,
  applyMenuTone,
  markMenuTones,
  positionMenu,
  registerContextMenuArranger,
  showBrowserTrashContext,
  type CardFlags,
  type ContextMenuDeps,
  type MenuTone,
};

export function showContextMenu(
  deps: ContextMenuDeps,
  node: TreeNode | null,
  event: MouseEvent,
  inBrowser = false,
  extra: Array<[string, () => void]> = [],
): void {
  if (node && !inBrowser) {
    const selected = deps.views.tree.selectedForMove(node);
    if (selected.length > 1 && selected.some(item => item.id === node.id)) {
      deps.nodes.showSelectionMenu(selected, event);
      return;
    }
  }
  const menu = menuElement();
  menu.replaceChildren();
  const item = (text: string, action: () => void, danger = false, id = text, tone?: MenuTone) => {
    const button = document.createElement('button');
    button.textContent = t(text);
    button.dataset.action = id;
    button.type = 'button';
    button.setAttribute('role', 'menuitem');
    button.className = danger ? 'danger' : '';
    applyMenuTone(button, text, tone);
    button.onclick = () => {
      menu.hidden = true;
      action();
    };
    menu.append(button);
    return button;
  };
  if (!node) {
    item('新建文件夹', () => void deps.nodes.newNode('folder', null));
  } else {
    const protectedFolder = isProtectedTodoFolder(node);
    if (!protectedFolder) item(t('修改显示名'), () => void deps.nodes.rename(node), false, '修改显示名');
    if (!protectedFolder) item('移至…', () => deps.nodes.showMovePicker(node));

    if (inBrowser && node.kind !== 'folder') {
      item(
        '留存判断 / 取消',
        () =>
          void deps.services.enqueue(async () => {
            const state = await deps.services.studyRequest('nodeStudy', { id: node.id });
            const hold = !state?.hold;
            const applyHold = async (next: boolean, undoGroup?: string) => {
              const group = await deps.services.studyRequest('setCardHold', { id: node.id, hold: next, undoGroup });
              if (deps.views.currentCardId() === node.id) {
                deps.refresh.patchCardFlags(node.id, { hold: next });
                deps.refresh.applyCardBadge();
              }
              if (deps.views.browser.visible) void deps.views.browser.refresh();
              return group;
            };
            const group = await applyHold(hold);
            deps.services.recordUndo({
              run: async applied => {
                await applyHold(!hold, group);
                applied();
              },
            });
            deps.services.message(hold ? t('已加入留存判断。') : t('已取消留存判断。'));
          }),
      );
    }

    if (deps.views.focusInTree && node.kind !== 'folder') {
      const focus = deps.views.focusInTree;
      item(
        focus.label,
        () =>
          void deps.services.enqueue(async () => {
            await deps.services.save();
            await focus.run(node.id);
          }),
        false,
        focus.label,
      );
    }
    if (node.kind === 'folder') {
      deps.nodes.setActiveFolder(node.id);
      const create = (kind: 'topic' | 'material' | 'cloze', label: string) =>
        item(label, () => void deps.nodes.newNode(kind, node.id, undefined, undefined, { stayInBrowser: inBrowser }));
      item('新建子文件夹', () => void deps.nodes.newNode('folder', node.id));
      create('topic', '新建主题');
      create('material', '新建提取');
      create('cloze', '新建检测卡');
      item('待办统计', () => void deps.actions.openStatistics(node.id));
    } else {
      const submenu = (label: string, populate: () => void, tone?: MenuTone) => {
        const button = item(
          label,
          () => {
            menu.replaceChildren();
            populate();
            markMenuTones(menu);
            positionMenu(menu, event);
          },
          false,
          label,
          tone,
        );
        button.setAttribute('aria-haspopup', 'menu');
        return button;
      };
      const directions = [
        ['新建父卡片', 'parent'],
        ['新建同级卡片', 'sibling'],
        ['新建子卡片', 'child'],
      ] as const;
      submenu('新建…卡片', () => {
        for (const [label, kind, tone] of [
          ['新建主题卡片', 'topic', 'topic'],
          ['新建检测卡片', 'cloze', 'cloze'],
          ['新建提取卡片', 'material', 'extract'],
        ] as const) {
          submenu(label, () => {
            for (const [name, relation] of directions)
              item(
                name,
                () => {
                  void deps.nodes.newNode(kind, relation === 'child' ? node.id : node.parentId, undefined, undefined, {
                    stayInBrowser: inBrowser,
                    wrapId: relation === 'parent' ? node.id : undefined,
                  });
                },
                false,
                name,
                tone,
              );
          });
        }
      });
      submenu('转换为…', () => {
        for (const [kind, label] of [
          ['topic', '转换为主题'],
          ['material', '转换为提取'],
          ['cloze', '转换为检测卡'],
        ] as const) {
          if (node.kind === kind) continue;
          item(
            label,
            () =>
              void deps.services.enqueue(async () => {
                const previousKind = node.kind as 'topic' | 'material' | 'cloze';
                const refreshAfterKind = async () => {
                  await deps.views.treeRefresh(node.parentId);
                  if (deps.views.currentCardId() === node.id) await deps.nodes.open(node.id, undefined, true);
                  if (deps.views.browser.visible) void deps.views.browser.refresh();
                  await deps.refresh.relations();
                  if (deps.views.session.study) {
                    await deps.views.session.refreshSnapshot();
                    deps.views.session.applyPresentation();
                  }
                  await deps.refresh.counts();
                };
                await deps.services.save();
                const changed = await deps.services.request<{ kindChangeUndo?: unknown }>('changeKind', {
                  id: node.id,
                  kind,
                });
                await refreshAfterKind();
                const undo = changed?.kindChangeUndo;
                deps.services.recordUndo({
                  run: async applied => {
                    await deps.services.save();
                    if (undo) await deps.services.request('undoChangeKind', undo);
                    else await deps.services.request('changeKind', { id: node.id, kind: previousKind });
                    await refreshAfterKind();
                    applied();
                  },
                });
              }),
          );
        }
        item('转换为关联', () => deps.actions.convertToRelated(node.id));
      });
      if (node.kind === 'cloze') {
        submenu('添加先修卡片', () => {
          for (const [label, action, options] of deps.actions.prerequisiteItems(node.id)) {
            item(label, action, false, label, options?.tone);
          }
        });
      }
      submenu(
        '添加关联卡片',
        () => {
          for (const [name, relation] of [
            ['添加父级关联卡片', 'parent'],
            ['添加同级关联卡片', 'sibling'],
            ['添加子级关联卡片', 'child'],
          ] as const) {
            item(name, () => deps.actions.createRelated(node.id, relation), false, name, 'related');
          }
        },
        'related',
      );
      item('卡片信息', () => void deps.actions.openCardInfo(node.id));
      const scheduleActions: HTMLButtonElement[] = [];
      if (node.kind === 'cloze') {
        scheduleActions.push(
          item(
            '记录一次遗忘',
            () =>
              void deps.services.enqueue(async () => {
                await deps.services.save();
                const eventId = await deps.services.studyRequest('recordForgotten', { id: node.id });
                deps.services.recordUndo({
                  run: async applied => {
                    await deps.services.save();
                    deps.views.session.study = await deps.services.studyRequest('reviewUndo', { eventId });
                    applied();
                    if (deps.views.session.study) await deps.views.session.present();
                    else await deps.refresh.counts();
                    if (deps.views.browser.visible) void deps.views.browser.refresh();
                  },
                });
                if (deps.views.session.study) {
                  const previous = deps.views.session.study.item?.id;
                  const next = await deps.views.session.refreshSnapshot();
                  if (!next) await deps.refresh.counts();
                  else if (
                    previous !== next.item?.id ||
                    (previous === node.id && deps.views.currentCardId() === node.id)
                  )
                    await deps.views.session.present();
                  else deps.views.session.renderControls();
                }
                await deps.refresh.counts();
                if (deps.views.browser.visible) void deps.views.browser.refresh();
                deps.services.message(t('已记录一次遗忘，可按 Ctrl+Z 撤销。'));
              }),
          ),
        );
      }
      if (!inBrowser || node.kind === 'cloze') {
        scheduleActions.push(
          item(
            '重置卡片待办数据…',
            () =>
              void deps.services.enqueue(async () => {
                const remember = await deps.services.confirmTodoReset(
                  false,
                  t('将「{0}」重置为新待办？保留优先度、历史记录与复习状态。', node.title),
                );
                if (!remember) return;
                await deps.services.save();
                const change = await deps.services.studyRequest('resetTodoMemory', { id: node.id });
                const refresh = async () => {
                  if (deps.views.session.study) {
                    deps.views.session.study = await deps.services.studyRequest('reviewRefresh');
                    await deps.views.session.present();
                  } else await deps.refresh.counts();
                  if (deps.views.browser.visible) void deps.views.browser.refresh();
                };
                deps.services.recordUndo({
                  cardId: node.id,
                  run: async applied => {
                    await deps.services.save();
                    await deps.services.studyRequest('restoreStudyEnabledBatch', { changes: [change] });
                    applied();
                    await refresh();
                  },
                });
                await refresh();
                await remember();
                deps.services.message(t('已重置卡片待办数据，可按 Ctrl+Z 撤销。'));
              }),
          ),
        );
      }
      if (node.kind === 'cloze') {
        scheduleActions.push(
          item(
            '重置卡片复习数据…',
            () =>
              void deps.services.enqueue(async () => {
                if (
                  !(await deps.services.ask(
                    t('重置卡片复习数据'),
                    '',
                    t('将「{0}」的复习数据重置为 FSRS 新卡？保留历史复习记录。', node.title),
                    { acceptLabel: t('重置') },
                  ))
                )
                  return;
                await deps.services.save();
                const change = await deps.services.studyRequest('resetMemory', { id: node.id });
                const refresh = async () => {
                  if (deps.views.session.study) {
                    deps.views.session.study = await deps.services.studyRequest('reviewRefresh');
                    await deps.views.session.present();
                  } else await deps.refresh.counts();
                  if (deps.views.browser.visible) void deps.views.browser.refresh();
                };
                deps.services.recordUndo({
                  cardId: node.id,
                  run: async applied => {
                    await deps.services.save();
                    await deps.services.studyRequest('restoreStudyEnabledBatch', { changes: [change] });
                    applied();
                    await refresh();
                  },
                });
                await refresh();
                deps.services.message(t('已重置卡片复习数据，可按 Ctrl+Z 撤销。'));
              }),
          ),
        );
        scheduleActions.push(
          item(
            '归零卡片所有算法历史…',
            () =>
              void deps.services.enqueue(async () => {
                if (
                  !(await deps.services.ask(
                    t('归零卡片所有算法历史'),
                    '',
                    t('清除「{0}」的排程和历史记录，优先度恢复为默认值？此操作不能撤销。', node.title),
                    { acceptLabel: t('归零') },
                  ))
                )
                  return;
                await deps.services.save();
                await deps.services.studyRequest('clearMemoryHistory', { id: node.id });
                deps.services.dropCardUndo?.(node.id);
                if (deps.views.session.study) {
                  deps.views.session.study = await deps.services.studyRequest('reviewRefresh');
                  await deps.views.session.present();
                } else await deps.refresh.counts();
                if (deps.views.browser.visible) void deps.views.browser.refresh();
                deps.services.message(t('已归零卡片所有算法历史，这张卡按新卡重新开始。'));
              }),
          ),
        );
      }

      const launchRun = item('运行启动命令', () => void deps.actions.launchCurrent(node.id));
      launchRun.hidden = true;
      const launchSet = item('设置启动命令…', () => void deps.actions.setLaunch(node.id));
      void deps.actions.loadLaunch(node.id).then(launch => {
        launchRun.hidden = !launch;
        launchSet.textContent = launch ? t('修改启动命令…') : t('设置启动命令…');
      });

      item(
        '内嵌终端',
        () =>
          void deps.services.enqueue(async () => {
            const launch = await deps.actions.loadLaunch(node.id);
            deps.actions.openTerminal(launch?.cwd);
          }),
      );
      const refreshSchedule = async () => {
        if (deps.views.currentCardId() === node.id) {
          const flags = await deps.services.studyRequest('nodeStudy', { id: node.id });
          if (flags) deps.refresh.patchCardFlags(node.id, flags);
          deps.refresh.applyCardBadge();
        }
        await deps.refresh.counts();
        if (deps.views.session.study) {
          deps.views.session.study = await deps.services.studyRequest('reviewRefresh');
          await deps.views.session.present();
        }
        if (deps.views.browser.visible) void deps.views.browser.refresh();
      };
      let state: CardFlags | null = null;
      const toggleReview = () => {
        if (node.kind !== 'cloze' || !state || state.hold) return;
        const previous = state.reviewEnabled;
        void deps.services.enqueue(async () => {
          let memoryMode: 'preserve' | 'new' | undefined;
          if (!previous) {
            const plan = await resolveEnrollmentMemory(deps.services.studyRequest, [node.id]);
            if (plan.cancel) return;
            memoryMode = plan.decisions[node.id];
          }
          await deps.services.save();
          const change = await deps.services.studyRequest('setStudyEnabled', {
            id: node.id,
            enabled: !previous,
            ...(memoryMode ? { memoryMode } : {}),
          });
          if (change) {
            deps.services.recordUndo({
              cardId: node.id,
              run: async applied => {
                await deps.services.save();
                await deps.services.studyRequest('restoreStudyEnabledBatch', { changes: [change] });
                applied();
                await refreshSchedule();
              },
            });
          }
          await refreshSchedule();
        });
      };
      const review = node.kind === 'cloze' ? item('加入复习', toggleReview, false, '加入／暂停复习') : null;
      if (review) review.disabled = true;
      const burial = item(
        '搁置',
        () => {
          if (!state || burial.disabled || burial.hidden) return;
          const previous = Boolean(state.buriedTodo ?? state.buried);
          void deps.services.enqueue(async () => {
            await deps.services.save();
            const { eventId } = await deps.services.studyRequest('setTodoBuried', { id: node.id, buried: !previous });
            deps.services.recordUndo({
              cardId: node.id,
              run: async applied => {
                await deps.services.save();
                await deps.services.studyRequest('setTodoBuried', {
                  id: node.id,
                  buried: previous,
                  undoEventId: eventId,
                });
                applied();
                await refreshSchedule();
              },
            });
            await refreshSchedule();
          });
        },
        false,
        '搁置／取消搁置',
      );
      burial.disabled = true;
      const grades = treeReadingButtons(deps.views, node, item, menu, toggleReview);
      for (const action of scheduleActions) action.disabled = true;
      void deps.services
        .studyRequest('nodeStudy', { id: node.id })
        .then(value => {
          if (!value) return;
          state = value;
          for (const button of grades) button.disabled = !canGradeTreeReading(value);
          for (const action of scheduleActions) action.disabled = Boolean(value.hold);
          if (review) {
            review.disabled = Boolean(value.hold);
            review.textContent = value.reviewEnabled ? t('暂停复习') : t('加入复习');
          }
          burial.hidden = !value.pushEnabled || value.reviewEnabled || Boolean(value.dismissed);
          burial.disabled = burial.hidden || Boolean(value.hold);
          burial.textContent = (value.buriedTodo ?? value.buried) ? t('取消搁置') : t('搁置');
        })
        .catch(error => deps.services.message(error instanceof Error ? error.message : String(error)));
    }

    for (const [label, action] of extra) item(label, action);
    menu.append(document.createElement('hr'));
    if (node.kind === 'folder') {
      if (isProtectedTodoFolder(node)) item('清空', () => void deps.nodes.clear(node), true);
      else {
        item('仅删除文件夹', () => void deps.nodes.remove(node, 'single'), true);
        item('删除整个文件夹', () => void deps.nodes.remove(node), true);
      }
    } else {
      item('仅删除此卡', () => void deps.nodes.remove(node, 'single'), true);
      item('删除全部卡片', () => void deps.nodes.remove(node), true);
    }
  }
  if (arrangeContextMenu(menu, inBrowser ? 'browser' : (node?.kind ?? 'blank'))) {
    markMenuTones(menu);
    positionMenu(menu, event);
  } else menu.hidden = true;
}
