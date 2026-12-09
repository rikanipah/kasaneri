/** 构建卡片操作菜单并调用界面动作。 */
import { t } from '../core/i18n';
import { parseAssetEmbed, type ImageOcclusionUndo } from '../core/image-occlusion';
import type { ImageOcclusionRequest, RelationRequest } from '../data/contracts';
import type { Material, TreeNode, MemoryTreeRowItem } from '../core/model';
import type { AttachmentTarget } from './editor';
import type { Draft } from './draft';
import type { UndoEntry } from './undo-stack';
import { editImageOcclusion } from './image-occlusion';
import { arrangeContextMenu } from './context-menu-settings';
import { applyMenuTone, markMenuTones, positionMenu, type MenuTone } from './context-menu';

export type { MenuTone };

type MenuOptions = { danger?: boolean; tone?: MenuTone };
type MenuEntry = readonly [string, () => void, MenuOptions?];

export type CardMenusDeps = {
  request: <T = any>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  save: () => Promise<void>;
  message: (text: string) => void;
  currentDraft: () => Draft | null;
  pickDirectCard: (id: string, zone: 'parent' | 'sibling' | 'child') => void;
  recordUndo: (entry: UndoEntry) => void;
  browser: {
    visible: boolean;
    hasUnsavedEdit(id: string, content: string, answer: string): boolean;
    reloadEdit(id: string): Promise<void>;
    refresh(): void;
  };
  tree: {
    refresh(ids: Array<string | null>, extra?: string): Promise<void>;
    reveal(id: string): Promise<void>;
  };
  cancelPrerequisite: (
    targetId: string,
    direction: NonNullable<MemoryTreeRowItem['prerequisiteDirection']>,
    focusId?: string | null,
  ) => void;
  relationsPanel: {
    openPicker(
      id: string,
      kind: 'related' | 'memory',
      onPick: (targetId: string) => void,
      scope?: 'all' | 'parent' | 'child' | 'sibling',
    ): void;
  };
  openCardInfo: (id: string) => Promise<void>;

  openWorkspace: (id: string) => void;
  refreshAfterLink: (kind: 'memory' | 'related') => void;
  refreshCardKinds: (cards: readonly TreeNode[]) => Promise<void>;
  refreshOcclusionViews: (sourceId: string, undo: ImageOcclusionUndo, undone?: boolean) => Promise<void>;
};

export interface CardMenus {
  showEditorInsertMenu(event: MouseEvent, attachment: () => void, fileLink: () => void): void;

  showAttachmentMenu(event: MouseEvent, attachment: AttachmentTarget, occlude?: () => Promise<void>): void;

  showWorkspaceAttachmentMenu(
    draft: Draft,
    section: 'question' | 'answer',
    event: MouseEvent,
    image: AttachmentTarget,
  ): void;

  createRelated(id: string, relation: 'parent' | 'child' | 'sibling'): void;
  convertToRelated(id: string): void;
  prerequisiteItems(id: string): MenuEntry[];

  relationContext(
    item: MemoryTreeRowItem,
    selected: MemoryTreeRowItem[],
    event: MouseEvent,
    focusId?: string | null,
    hasDirectParent?: boolean,
  ): void;

  openMemoryCard(id: string): void;

  openCard(id: string): void;
}

export function mountCardMenus(deps: CardMenusDeps): CardMenus {
  const menuElement = () => document.getElementById('context-menu') as HTMLElement;

  const showEditorInsertMenu: CardMenus['showEditorInsertMenu'] = (event, attachment, fileLink) => {
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, action] of [
      ['插入附件…', attachment],
      ['插入外部文件链接…', fileLink],
    ] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = t(label);
      button.dataset.action = label;
      button.setAttribute('role', 'menuitem');
      button.onclick = () => {
        menu.hidden = true;
        action();
      };
      menu.append(button);
    }
    if (arrangeContextMenu(menu, 'editor')) {
      markMenuTones(menu);
      positionMenu(menu, event);
    } else menu.hidden = true;
  };

  const showAttachmentMenu: CardMenus['showAttachmentMenu'] = (event, attachment, occlude) => {
    const menu = menuElement();
    menu.replaceChildren();
    const add = (label: string, run: () => void | Promise<void>, danger = false) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.action = label;
      button.textContent = t(label);
      button.setAttribute('role', 'menuitem');
      button.classList.toggle('danger', danger);
      button.onclick = () => {
        menu.hidden = true;
        void Promise.resolve()
          .then(run)
          .catch(error => deps.message(String(error)));
      };
      menu.append(button);
    };
    const name = document.createElement('label');
    name.className = 'image-menu-name';
    const label = document.createElement('span');
    label.textContent = t('名字');
    const input = document.createElement('input');
    input.type = 'text';
    input.value = attachment.filename;
    input.spellcheck = false;
    name.append(label, input);
    menu.append(name);
    input.onchange = () => attachment.rename(input.value);
    input.onkeydown = event => {
      if (event.isComposing || event.key !== 'Enter') return;
      event.preventDefault();
      attachment.rename(input.value);
      menu.hidden = true;
    };
    if (attachment.isImage) {
      add('打开原图', async () => {
        await deps.request('openImageAsset', { id: attachment.assetId });
      });
      add('复制图片', async () => {
        await deps.request('copyImageAsset', { id: attachment.assetId });
        deps.message(t('已复制'));
      });
      if (!attachment.masked && occlude) add('图片遮挡…', occlude);
    }
    if (attachment.isAudio) {
      add('复制音频', async () => {
        await navigator.clipboard.writeText(attachment.token);
        deps.message(t('已复制'));
      });
      if (!attachment.readOnly) {
        add('剪切音频', async () => {
          await navigator.clipboard.writeText(attachment.token);
          attachment.removeReference();
          deps.message(t('已剪切'));
        });
      }
    }
    add('在系统文件管理器中打开', async () => {
      await deps.request('revealAttachment', { id: attachment.assetId });
    });
    add(attachment.isImage ? '移除图片引用' : '从正文移除附件', attachment.removeReference, true);
    if (arrangeContextMenu(menu, 'image')) {
      markMenuTones(menu);
      positionMenu(menu, event);
    } else menu.hidden = true;
  };

  const showWorkspaceAttachmentMenu: CardMenus['showWorkspaceAttachmentMenu'] = (draft, section, event, image) => {
    showAttachmentMenu(event, image, () =>
      deps.enqueue(async () => {
        if (deps.currentDraft() !== draft) return;
        await deps.save();
        const embed = parseAssetEmbed(image.token);
        const text = section === 'answer' ? draft.answer : draft.content;
        if (!embed || text.slice(image.from, image.from + image.token.length) !== image.token)
          throw Error(t('图片位置已变化，请重新打开图片。'));
        const boxes = await editImageOcclusion(image.url, image.filename, embed.boxes);
        if (!boxes) return;
        const sourceId = draft.note.id;
        const requestOcclusion: ImageOcclusionRequest = deps.request;
        const undo = await requestOcclusion('saveImageOcclusion', {
          id: sourceId,
          section,
          from: image.from,
          token: image.token,
          revision: draft.note.revision,
          boxes,
        });
        if (!undo.changes.length && !undo.created.length) return;
        deps.recordUndo({
          run: async applied => {
            await deps.save();
            if (deps.browser.visible) {
              for (const id of new Set([...undo.created, ...undo.changes.map(change => change.id)])) {
                const note = await deps.request<Material | null>('get', { id });
                if (note && deps.browser.hasUnsavedEdit(id, note.content, note.answer))
                  throw Error(t('请先保存浏览器里的卡片编辑。'));
              }
            }
            await requestOcclusion('undoImageOcclusion', undo);
            applied();
            await deps.refreshOcclusionViews(sourceId, undo, true);
          },
        });
        await deps.refreshOcclusionViews(sourceId, undo);
        if (undo.created.length) deps.message(t('已生成 {0} 张检测卡', undo.created.length));
      }),
    );
  };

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
      const changed: TreeNode[] = [];
      try {
        for (const id of ids) {
          const card = await deps.request<TreeNode | null>('get', { id });
          if (!card || card.kind === kind || card.kind === 'folder') continue;
          await deps.request('changeKind', { id, kind });
          changed.push(card);
        }
      } finally {
        if (changed.length) {
          deps.recordUndo({
            run: async applied => {
              await deps.save();
              const restored: TreeNode[] = [];
              try {
                for (const card of changed) {
                  await deps.request('changeKind', { id: card.id, kind: card.kind });
                  restored.push(card);
                }
                applied();
              } finally {
                if (restored.length) await deps.refreshCardKinds(restored);
              }
            },
          });
          await deps.refreshCardKinds(changed);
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
