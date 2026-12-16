/** 构建卡片操作菜单并调用界面动作。 */
import { t } from '../../core/i18n';
import type { Material, RelationRequest, TreeNode } from '../../core/model';
import { arrangeContextMenu } from '../preferences';
import { applyMenuTone, markMenuTones, positionMenu, type MenuTone } from '../primitives';

import { createAttachmentMenus } from './attachment-menus';
import type { CardMenus, CardMenusDeps } from './card-menus-deps';

export type { CardMenus, CardMenusDeps, MenuTone };

type MenuOptions = { danger?: boolean; tone?: MenuTone };
type MenuEntry = readonly [string, () => void, MenuOptions?];

export function mountCardMenus(groupedDeps: CardMenusDeps): CardMenus {
  const deps = {
    ...groupedDeps.services,
    ...groupedDeps.state,
    ...groupedDeps.views,
    refreshAfterLink: groupedDeps.refresh.afterLink,
    refreshCardKinds: groupedDeps.refresh.cardKinds,
    refreshOcclusionViews: groupedDeps.refresh.occlusionViews,
  };
  const menuElement = () => document.getElementById('context-menu') as HTMLElement;
  const { showEditorInsertMenu, showAttachmentMenu, showWorkspaceAttachmentMenu } = createAttachmentMenus(groupedDeps);

  const createRelated: CardMenus['createRelated'] = (id, relation) => {
    deps.relationsPanel.openPicker(
      id,
      'related',
      targetId =>
        void deps.enqueue(async () => {
          await deps.request('addRelatedCard', { id, targetId, relation });
          await deps.refreshAfterLink('memory');
        }),
    );
  };

  const convertToRelated: CardMenus['convertToRelated'] = id =>
    void deps.enqueue(async () => {
      await deps.save();
      const target = await deps.request<Material | null>('get', { id });
      if (!target) return;
      const sourceId = target.sourceId ?? target.parentId;
      const source = sourceId ? await deps.request<Material | null>('get', { id: sourceId }) : null;
      if (!source || source.kind === 'folder') {
        createRelated(id, 'sibling');
        return;
      }
      if (target.anchor) {
        await deps.request('convertHighlight', {
          sourceId: source.id,
          targetId: id,
          section: target.anchor.section ?? 'question',
          revision: source.revision,
          relation: 'child',
          directed: false,
        });
      } else {
        await deps.request('addRelatedCard', { id: source.id, targetId: id, relation: 'child' });
      }
      await deps.refreshAfterLink('memory');
    });

  const pickPrerequisites = (id: string, role: 'parent' | 'child'): void => {
    void window.reading
      .pickCard({ sourceId: id, kind: 'memory', scope: 'all', multiple: true, cardKind: 'cloze' })
      .then(targetIds => {
        if (!targetIds?.length) return;
        void deps.enqueue(async () => {
          const relationRequest: RelationRequest = deps.request;
          await relationRequest('addMemoryPrerequisites', { id, targetIds, role });
          await deps.refreshAfterLink('memory');
        });
      })
      .catch(error => deps.message(String(error)));
  };
  const prerequisiteItems = (id: string): MenuEntry[] => [
    ['添加先修父卡片', () => pickPrerequisites(id, 'parent')],
    ['添加先修子卡片', () => pickPrerequisites(id, 'child')],
  ];
  const relatedItems = (id: string): MenuEntry[] => [
    ['添加父级关联卡片', () => createRelated(id, 'parent'), { tone: 'related' }],
    ['添加同级关联卡片', () => createRelated(id, 'sibling'), { tone: 'related' }],
    ['添加子级关联卡片', () => createRelated(id, 'child'), { tone: 'related' }],
  ];
  const openMemoryCard: CardMenus['openMemoryCard'] = id => {
    void deps.enqueue(async () => {
      await deps.save();
      await deps.request('cardWindow', { id });
    });
  };

  const removeMemorySelection = (ids: string[]): void =>
    void deps.enqueue(async () => {
      await deps.save();
      const relationRequest: RelationRequest = deps.request;
      const undo = await relationRequest('removeCurrentCardRelations', { ids });
      if (!undo.removed.length && !undo.prerequisites?.length) return;
      deps.recordUndo({
        run: async applied => {
          await deps.save();
          await relationRequest('restoreCardRelations', undo);
          applied();
          await deps.refreshAfterLink('memory');
        },
      });
      await deps.refreshAfterLink('memory');
    });

  const convertSelectionKinds = (ids: string[], kind: 'topic' | 'material' | 'cloze'): void =>
    void deps.enqueue(async () => {
      await deps.save();
      const changed: Array<{ card: TreeNode; undo?: unknown }> = [];
      try {
        for (const id of ids) {
          const card = await deps.request<TreeNode | null>('get', { id });
          if (!card || card.kind === kind || card.kind === 'folder') continue;
          const result = await deps.request<{ kindChangeUndo?: unknown }>('changeKind', { id, kind });
          changed.push({ card, undo: result?.kindChangeUndo });
        }
      } finally {
        if (changed.length) {
          deps.recordUndo({
            run: async applied => {
              await deps.save();
              const restored: TreeNode[] = [];
              try {
                for (const entry of changed) {
                  if (entry.undo) await deps.request('undoChangeKind', entry.undo);
                  else await deps.request('changeKind', { id: entry.card.id, kind: entry.card.kind });
                  restored.push(entry.card);
                }
                applied();
              } finally {
                if (restored.length) await deps.refreshCardKinds(restored);
              }
            },
          });
          await deps.refreshCardKinds(changed.map(entry => entry.card));
        }
      }
    });

  const relationContext: CardMenus['relationContext'] = (row, selected, event, focusId, hasDirectParent) => {
    const { id: targetId, relation, relatedRole, prerequisiteRole, prerequisiteDirection, role } = row;
    const ids = [...new Set(selected.map(card => card.id))];
    const menu = menuElement();
    menu.replaceChildren();
    const button = (label: string, action: () => void, options?: MenuOptions) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.textContent = t(label);
      item.dataset.action = label;
      item.setAttribute('role', 'menuitem');
      if (options?.danger) item.classList.add('danger');
      applyMenuTone(item, label, options?.tone);
      item.onclick = () => {
        menu.hidden = true;
        action();
      };
      return item;
    };

    const show = (entries: MenuEntry[], arrange: boolean) => {
      menu.replaceChildren(...entries.map(([label, action, options]) => button(label, action, options)));
      if (arrange && !arrangeContextMenu(menu, 'relation')) {
        menu.hidden = true;
        return;
      }
      markMenuTones(menu);
      positionMenu(menu, event);
    };
    const submenu = (label: string, tone: MenuTone, entries: MenuEntry[]): MenuEntry => [
      label,
      () => show(entries, false),
      { tone },
    ];
    const kinds: MenuEntry[] = (
      [
        ['topic', '转换为主题'],
        ['material', '转换为提取'],
        ['cloze', '转换为检测卡'],
      ] as const
    )
      .filter(([kind]) => selected.some(card => card.kind !== kind))
      .map(([kind, label]) => [label, () => convertSelectionKinds(ids, kind)]);
    const removeSelection: MenuEntry = ['仅移除当前关联', () => removeMemorySelection(ids), { danger: true }];
    if (ids.length > 1) {
      show([submenu('转换为…', 'white', kinds), removeSelection], false);
      return;
    }
    const items: MenuEntry[] = [
      ['打开', () => openMemoryCard(targetId)],

      [
        '在待办树中聚焦',
        () =>
          void deps.enqueue(async () => {
            await deps.tree.reveal(targetId);
            openCard(targetId);
          }),
      ],
      ['卡片信息', () => void deps.openCardInfo(targetId)],
    ];
    if (prerequisiteDirection) {
      const label = prerequisiteRole === 'parent' ? '取消先修父卡关系' : '取消先修子卡关系';
      items.unshift([label, () => deps.cancelPrerequisite(targetId, prerequisiteDirection, focusId)]);
    }

    if (row.kind === 'cloze') {
      items.push(submenu('添加先修卡片', 'prerequisite', prerequisiteItems(targetId)));
    }
    const focus = focusId ?? deps.currentDraft()?.note.id ?? targetId;
    const directItems: MenuEntry[] = (
      [
        ['定向直属父卡片', 'parent'],
        [hasDirectParent ? '定向直属同级卡片' : '定向直属并列卡片', 'sibling'],
        ['定向直属子卡片', 'child'],
      ] as const
    ).map(([label, zone]) => [label, () => deps.pickDirectCard(focus, zone)]);
    items.push(submenu('定向直属卡片', 'white', directItems));
    items.push(submenu('添加关联卡片', 'related', relatedItems(targetId)));
    const currentId = focusId ?? deps.currentDraft()?.note.id ?? null;
    const convertEntries: MenuEntry[] = [...kinds];
    if (currentId && currentId !== targetId) {
      if (!prerequisiteDirection && row.kind === 'cloze') {
        convertEntries.push([
          '先修',
          () =>
            void deps.enqueue(async () => {
              await deps.save();
              const prereqRole: 'parent' | 'child' = role === 'parent' ? 'parent' : 'child';
              const relationRequest: RelationRequest = deps.request;
              const added = await relationRequest('addMemoryPrerequisites', {
                id: currentId,
                targetIds: [targetId],
                role: prereqRole,
              });
              if (relation?.kind === 'related')
                await relationRequest('removeCardRelation', { id: currentId, relation });
              if (added || relation?.kind === 'related') {
                const [prereqOwner, prereqCard] =
                  prereqRole === 'child' ? [currentId, targetId] : [targetId, currentId];
                deps.recordUndo({
                  run: async applied => {
                    await deps.save();
                    if (added) {
                      await deps.request('setPrerequisite', {
                        id: prereqOwner,
                        prerequisiteId: prereqCard,
                        mode: 'ignore',
                        expected: 'require',
                      });
                    }
                    if (relation?.kind === 'related') {
                      await relationRequest('addRelatedCard', { id: currentId, targetId, relation: relatedRole });
                    }
                    applied();
                    await deps.refreshAfterLink('memory');
                  },
                });
              }
              await deps.refreshAfterLink('memory');
            }),
          { tone: 'white' },
        ]);
      }
      if (relation?.kind !== 'related' || prerequisiteDirection) {
        const choices: MenuEntry[] = (
          [
            ['关联父级', 'parent'],
            ['关联子级', 'child'],
            ['关联同级', 'sibling'],
          ] as const
        ).map(([label, zone]) => [
          label,
          () =>
            void deps.enqueue(async () => {
              await deps.save();
              const relationRequest: RelationRequest = deps.request;
              const added = await relationRequest('addRelatedCard', { id: currentId, targetId, relation: zone });
              if (prerequisiteDirection) {
                const [id, prerequisiteId] =
                  prerequisiteDirection === 'requires' ? [currentId, targetId] : [targetId, currentId];
                await deps.request('setPrerequisite', { id, prerequisiteId, mode: 'ignore', expected: 'require' });
              }
              if (added || prerequisiteDirection)
                deps.recordUndo({
                  run: async applied => {
                    await deps.save();
                    if (added)
                      await relationRequest('removeCardRelation', {
                        id: currentId,
                        relation: { kind: 'related', parentId: currentId, childId: targetId },
                      });
                    if (prerequisiteDirection) {
                      const [id, prerequisiteId] =
                        prerequisiteDirection === 'requires' ? [currentId, targetId] : [targetId, currentId];
                      await deps.request('setPrerequisite', {
                        id,
                        prerequisiteId,
                        mode: 'require',
                        expected: 'ignore',
                      });
                    }
                    applied();
                    await deps.refreshAfterLink('memory');
                  },
                });
              await deps.refreshAfterLink('memory');
            }),
          { tone: 'related' },
        ]);
        convertEntries.push(submenu('关联', 'related', choices));
      }
    }
    const addSubEntries: MenuEntry[] = [
      submenu('定向直属卡片', 'white', directItems),
      submenu('添加关联卡片', 'related', relatedItems(targetId)),
    ];
    if (row.kind === 'cloze') {
      addSubEntries.unshift(submenu('添加先修卡片', 'prerequisite', prerequisiteItems(targetId)));
    }
    convertEntries.push(submenu('添加', 'white', addSubEntries));
    items.push(submenu('转换为…', 'white', convertEntries), removeSelection);
    show(items, true);
  };

  const openCard: CardMenus['openCard'] = id => {
    void deps.enqueue(async () => {
      await deps.save();
      deps.openWorkspace(id);
    });
  };

  return {
    showEditorInsertMenu,
    showAttachmentMenu,
    showWorkspaceAttachmentMenu,
    prerequisiteItems,
    createRelated,
    convertToRelated,
    relationContext,
    openMemoryCard,
    openCard,
  };
}
