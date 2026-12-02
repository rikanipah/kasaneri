import { t } from '../core/i18n';
import { parseAssetEmbed, type ImageOcclusionUndo } from '../core/image-occlusion';
import type { ImageOcclusionRequest } from '../data/image-occlusion-contracts';
import type { Material, TreeNode } from '../core/model';
import type { CardRelationKey } from '../core/model';
import type {RelationRequest} from '../data/relation-contracts';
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
  createMemoryChild: (id: string, kind: 'topic' | 'material' | 'cloze', title?: string) => void;
  cancelPrerequisite: (targetId: string) => void;
  relationsPanel: { openPicker(id: string, kind?: 'related' | 'memory', onPick?: (targetId: string) => void, scope?: 'all' | 'parent' | 'child' | 'sibling'): void };
  openCardInfo: (id: string) => Promise<void>;
  openWorkspace: (id: string) => void;
  refreshAfterLink: (kind: 'memory' | 'related') => void;
  refreshOcclusionViews: (sourceId: string, undo: ImageOcclusionUndo, undone?: boolean) => Promise<void>;
};

export interface CardMenus {
  showEditorInsertMenu(event: MouseEvent, attachment: () => void, fileLink: () => void): void;
  showAttachmentMenu(event: MouseEvent, attachment: AttachmentTarget, occlude?: () => Promise<void>): void;
  showWorkspaceAttachmentMenu(draft: Draft, section: 'question' | 'answer', event: MouseEvent, image: AttachmentTarget): void;
  createRelated(id: string, relation: 'parent' | 'child' | 'sibling'): void;
  convertToRelated(id: string): void;
  memoryActions(id: string, kind: 'topic' | 'material' | 'cloze'): Array<readonly [string, () => void, MenuOptions?]>;
  relationContext(targetId: string, kind: TreeNode['kind'], relation: CardRelationKey | null, event: MouseEvent, prerequisite?: boolean, role?: string): void;
  openMemoryCard(id: string): void;
  openCard(id: string): void;
}

export function mountCardMenus(deps: CardMenusDeps): CardMenus {
  const menuElement = () => document.getElementById('context-menu') as HTMLElement;

  const showEditorInsertMenu: CardMenus['showEditorInsertMenu'] = (event, attachment, fileLink) => {
    const menu = menuElement();
    menu.replaceChildren();
    for (const [label, action] of [['插入附件…', attachment], ['插入外部文件链接…', fileLink]] as const) {
      const button = document.createElement('button');
      button.type = 'button';button.textContent = t(label);button.dataset.action = label;button.setAttribute('role', 'menuitem');
      button.onclick = () => { menu.hidden = true;action(); };
      menu.append(button);
    }
    if (arrangeContextMenu(menu, 'editor')) { markMenuTones(menu); positionMenu(menu, event); } else menu.hidden = true;
  };

  const showAttachmentMenu: CardMenus['showAttachmentMenu'] = (event, attachment, occlude) => {
    const menu = menuElement();menu.replaceChildren();
    const add = (label: string, run: () => void | Promise<void>, danger = false) => {
      const button = document.createElement('button');button.type = 'button';button.dataset.action = label;
      button.textContent = t(label);button.setAttribute('role', 'menuitem');button.classList.toggle('danger', danger);
      button.onclick = () => { menu.hidden = true;void Promise.resolve().then(run).catch(error => deps.message(String(error))); };
      menu.append(button);
    };
    const name = document.createElement('label');name.className = 'image-menu-name';
    const label = document.createElement('span');label.textContent = t('名字');
    const input = document.createElement('input');input.type = 'text';input.value = attachment.filename;input.spellcheck = false;
    name.append(label, input);menu.append(name);
    input.onchange = () => attachment.rename(input.value);
    input.onkeydown = event => {
      if (event.isComposing || event.key !== 'Enter') return;
      event.preventDefault();
      attachment.rename(input.value);menu.hidden = true;
    };
    if (attachment.isImage) {
      add('打开原图', async () => { await deps.request('openImageAsset', { id: attachment.assetId }); });
      add('复制图片', async () => { await deps.request('copyImageAsset', { id: attachment.assetId });deps.message(t('已复制')); });
      if (!attachment.masked && occlude) add('图片遮挡…', occlude);
    }
    add('在系统文件管理器中打开', async () => { await deps.request('revealAttachment', { id: attachment.assetId }); });
    add(attachment.isImage ? '移除图片引用' : '从正文移除附件', attachment.removeReference, true);
    if (arrangeContextMenu(menu, 'image')) { markMenuTones(menu); positionMenu(menu, event); } else menu.hidden = true;
  };

  const showWorkspaceAttachmentMenu: CardMenus['showWorkspaceAttachmentMenu'] = (draft, section, event, image) => {
    showAttachmentMenu(event, image, () => deps.enqueue(async () => {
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
        id: sourceId, section, from: image.from, token: image.token, revision: draft.note.revision, boxes,
      });
      if (!undo.changes.length && !undo.created.length) return;
      deps.recordUndo({ run: async applied => {
        await deps.save();
        if (deps.browser.visible) {
          for (const id of new Set([...undo.created, ...undo.changes.map(change => change.id)])) {
            const note = await deps.request<Material | null>('get', { id });
            if (note && deps.browser.hasUnsavedEdit(id, note.content, note.answer)) throw Error(t('请先保存浏览器里的卡片编辑。'));
          }
        }
        await requestOcclusion('undoImageOcclusion', undo);
        applied();
        await deps.refreshOcclusionViews(sourceId, undo, true);
      } });
      await deps.refreshOcclusionViews(sourceId, undo);
      if (undo.created.length) deps.message(t('已生成 {0} 张检测卡', undo.created.length));
    }));
  };

  const changeMemory = async (ids: string[], run: () => Promise<void>): Promise<void> => {
    type Edge = { parentId: string; childId: string };
    const before = await deps.request<Edge[]>('memoryEdges', { ids });
    await run();
    const after = await deps.request<Edge[]>('memoryEdges', { ids });
    const key = (edge: Edge) => edge.parentId + '→' + edge.childId;
    if (before.map(key).sort().join('|') === after.map(key).sort().join('|')) return;
    deps.recordUndo({ run: async applied => {
      await deps.save();
      await deps.request('restoreMemoryEdges', { before, after });
      applied();
      await deps.refreshAfterLink('memory');
    } });
  };

  const createRelated: CardMenus['createRelated'] = (id, relation) => {
    deps.relationsPanel.openPicker(id, 'related', targetId => void deps.enqueue(async () => {
      await deps.request('addRelatedCard', {id, targetId, relation});
      await deps.refreshAfterLink('memory');
    }));
  };

  const convertToRelated: CardMenus['convertToRelated'] = id => void deps.enqueue(async () => {
    await deps.save();
    const target = await deps.request<Material | null>('get', {id});
    if (!target) return;
    const sourceId = target.sourceId ?? target.parentId;
    const source = sourceId ? await deps.request<Material | null>('get', {id: sourceId}) : null;
    if (!source || source.kind === 'folder') {
      createRelated(id, 'sibling');
      return;
    }
    if (target.anchor) {
      await deps.request('convertHighlight', {
        sourceId: source.id, targetId: id, section: target.anchor.section ?? 'question',
        revision: source.revision, relation: 'child', directed: false,
      });
    } else {
      await deps.request('addRelatedCard', {id: source.id, targetId: id});
    }
    await deps.refreshAfterLink('memory');
  });

  const prerequisiteItems = (id: string): MenuEntry[] => [
    ['添加先修父卡片', () => deps.relationsPanel.openPicker(id, 'memory', targetId => void deps.enqueue(async () => {
      await deps.request('addMemoryChild', { id: targetId, targetId: id, requireParentPrerequisite: true });
      await deps.refreshAfterLink('memory');
    })), { tone: 'white' }],
    ['添加先修子卡片', () => deps.relationsPanel.openPicker(id, 'memory'), { tone: 'white' }],
  ];
  const relatedItems = (id: string): MenuEntry[] => [
    ['添加同级关联卡片', () => createRelated(id, 'sibling'), { tone: 'related' }],
    ['添加子级关联卡片', () => createRelated(id, 'child'), { tone: 'related' }],
    ['添加父级关联卡片', () => createRelated(id, 'parent'), { tone: 'related' }],
  ];
  const memoryActions: CardMenus['memoryActions'] = (id) => [
    ...prerequisiteItems(id),
    ...relatedItems(id),
  ];

  const openMemoryCard: CardMenus['openMemoryCard'] = id => {
    void deps.enqueue(async () => { await deps.save();await deps.request('cardWindow', { id }); });
  };

  const relationContext: CardMenus['relationContext'] = (targetId, kind, relation, event, prerequisite, role) => {
    const menu = menuElement();menu.replaceChildren();
    const button = (label: string, action: () => void, options?: MenuOptions) => {
      const item = document.createElement('button');item.type = 'button';item.textContent = t(label);item.dataset.action = label;
      item.setAttribute('role', 'menuitem');
      if (options?.danger) item.classList.add('danger');
      if (options?.tone) item.classList.add('tone-' + options.tone);
      applyMenuTone(item, label);
      item.onclick = () => { menu.hidden = true;action(); };
      return item;
    };
    const show = (entries: MenuEntry[], arrange: boolean) => {
      menu.replaceChildren(...entries.map(([label, action, options]) => button(label, action, options)));
      if (arrange && !arrangeContextMenu(menu, 'relation')) { menu.hidden = true;return; }
      markMenuTones(menu);
      positionMenu(menu, event);
    };
    const items: MenuEntry[] = [
      ['打开', () => openMemoryCard(targetId)],
      ['在目录树中聚焦', () => void deps.enqueue(async () => {
        await deps.tree.reveal(targetId);
        openCard(targetId);
      })],
      ['卡片信息', () => void deps.openCardInfo(targetId)],
    ];
    if (prerequisite) {
      const label = role === 'parent' ? '取消先修父卡关系' : role === 'child' ? '取消先修子卡关系' : '取消先修关系';
      items.unshift([label, () => void deps.cancelPrerequisite(targetId)]);
    }
    if (kind !== 'folder') {
      const submenu = (label: string, tone: MenuTone, entries: MenuEntry[]): MenuEntry =>
        [label, () => show(entries, false), { tone }];
      items.push(submenu('添加先修卡片', 'white', prerequisiteItems(targetId)));
      items.push(submenu('定向关联卡片', 'related', [
        ['定向关联父卡片', () => deps.relationsPanel.openPicker(targetId, 'related', parentId => void deps.enqueue(async () => {
          await changeMemory([targetId, parentId], async () => {
            await deps.request('addMemoryChild', { id: parentId, targetId });
          });
          await deps.refreshAfterLink('memory');
        }), 'parent'), { tone: 'related' }],
        ['定向关联子卡片', () => deps.relationsPanel.openPicker(targetId, 'related', childId => void deps.enqueue(async () => {
          await changeMemory([targetId, childId], async () => {
            await deps.request('addMemoryChild', { id: targetId, targetId: childId });
          });
          await deps.refreshAfterLink('memory');
        }), 'child'), { tone: 'related' }],
        ['定向关联同级卡片', () => deps.relationsPanel.openPicker(targetId, 'related', siblingId => void deps.enqueue(async () => {
          const relations = await deps.request<Array<{ parentId: string; childId: string; kind: string }>>('cardRelations', { id: targetId });
          const parentId = relations.find(relation => relation.kind === 'memory' && relation.childId === targetId)?.parentId;
          if (!parentId) { deps.message(t('这张卡还没有记忆上级，先定向关联一个父卡片。')); return; }
          await changeMemory([targetId, siblingId, parentId], async () => {
            await deps.request('addMemoryChild', { id: parentId, targetId: siblingId });
          });
          await deps.refreshAfterLink('memory');
        }), 'sibling'), { tone: 'related' }],
      ]));
      items.push(submenu('添加关联卡片', 'related', relatedItems(targetId)));
      items.push(['仅移除当前关联', () => void deps.enqueue(async () => {
        await deps.save();
        const relationRequest:RelationRequest=deps.request;
        const undo=await relationRequest('removeCurrentCardRelations',{id:targetId});
        deps.recordUndo({ run: async applied => {
          await deps.save();
          await relationRequest('restoreCardRelations',undo);
          applied();
          await deps.refreshAfterLink('memory');
        } });
        await deps.refreshAfterLink('memory');
      }), { danger: true }]);
    }
    show(items, true);
  };

  const openCard: CardMenus['openCard'] = id => { void deps.enqueue(async () => { await deps.save();deps.openWorkspace(id); }); };

  return { showEditorInsertMenu, showAttachmentMenu, showWorkspaceAttachmentMenu, memoryActions, createRelated, convertToRelated, relationContext, openMemoryCard, openCard };
}
