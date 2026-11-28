import { t } from '../core/i18n';
import { parseAssetEmbed, type ImageOcclusionUndo } from '../core/image-occlusion';
import type { Material, TreeNode } from '../core/model';
import type { CardRelationKey } from '../core/model';
import type { AttachmentTarget } from './editor';
import type { Draft } from './draft';
import type { UndoEntry } from './undo-stack';
import { editImageOcclusion } from './image-occlusion';
import { arrangeContextMenu } from './context-menu-settings';
import { positionMenu } from './context-menu';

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
  relationsPanel: { openPicker(id: string, kind?: 'related' | 'memory'): void };
  openCardInfo: (id: string) => Promise<void>;
  refreshAfterLink: (kind: 'memory' | 'related') => void;
  refreshOcclusionViews: (sourceId: string, undo: ImageOcclusionUndo, undone?: boolean) => Promise<void>;
};

export interface CardMenus {
  showEditorInsertMenu(event: MouseEvent, attachment: () => void, fileLink: () => void): void;
  showAttachmentMenu(event: MouseEvent, attachment: AttachmentTarget, occlude?: () => Promise<void>): void;
  showWorkspaceAttachmentMenu(draft: Draft, section: 'question' | 'answer', event: MouseEvent, image: AttachmentTarget): void;
  memoryActions(id: string, kind: 'topic' | 'material' | 'cloze'): Array<readonly [string, () => void]>;
  relationContext(targetId: string, kind: TreeNode['kind'], relation: CardRelationKey | null, event: MouseEvent): void;
  openMemoryCard(id: string): void;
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
    if (arrangeContextMenu(menu, 'editor')) positionMenu(menu, event); else menu.hidden = true;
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
    if (arrangeContextMenu(menu, 'image')) positionMenu(menu, event); else menu.hidden = true;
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
      const undo = await deps.request<ImageOcclusionUndo>('saveImageOcclusion', {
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
        await deps.request('undoImageOcclusion', undo);
        applied();
        await deps.refreshOcclusionViews(sourceId, undo, true);
      } });
      await deps.refreshOcclusionViews(sourceId, undo);
      if (undo.created.length) deps.message(t('已生成 {0} 张检测卡', undo.created.length));
    }));
  };

  const memoryActions: CardMenus['memoryActions'] = (id, kind) => {
    const items: Array<readonly [string, () => void]> = [
      ['新建检测子卡片(空)', () => void deps.createMemoryChild(id, 'cloze')],
      ['新建提取子卡片(空)', () => void deps.createMemoryChild(id, 'material')],
      ['关联卡片…', () => deps.relationsPanel.openPicker(id)],
    ];
    if (kind === 'cloze') items.unshift(['先修检测子卡片', () => deps.relationsPanel.openPicker(id, 'memory')]);
    if (kind === 'topic') items.unshift(['新建主题子卡片', () => void deps.createMemoryChild(id, 'topic')]);
    return items;
  };

  const openMemoryCard: CardMenus['openMemoryCard'] = id => {
    void deps.enqueue(async () => { await deps.save();await deps.request('cardWindow', { id }); });
  };

  const relationContext: CardMenus['relationContext'] = (targetId, kind, relation, event) => {
    const menu = menuElement();menu.replaceChildren();
    const items: Array<readonly [string, () => void, boolean?]> = [
      ['打开', () => openMemoryCard(targetId)],
      ['在目录树中定位', () => void deps.enqueue(() => deps.tree.reveal(targetId))],
      ['卡片信息', () => void deps.openCardInfo(targetId)],
    ];
    if (kind !== 'folder') items.push(...memoryActions(targetId, kind));
    if (kind !== 'folder') items.push(['移除所有关联', () => void deps.enqueue(async () => {
      await deps.request('removeAllCardRelations', { id: targetId });
      await deps.refreshAfterLink('memory');
    }), true]);
    if (relation) items.push(['移除关联', () => void deps.enqueue(async () => {
      await deps.request('removeCardRelation', { id: targetId, relation });
      await deps.refreshAfterLink(relation.kind);
    }), true]);
    for (const [label, action, danger] of items) {
      const item = document.createElement('button');item.type = 'button';item.textContent = t(label);item.dataset.action = label;
      item.setAttribute('role', 'menuitem');
      item.classList.toggle('danger', danger === true);
      item.onclick = () => { menu.hidden = true;action(); };
      menu.append(item);
    }
    if (arrangeContextMenu(menu, 'relation')) positionMenu(menu, event); else menu.hidden = true;
  };

  return { showEditorInsertMenu, showAttachmentMenu, showWorkspaceAttachmentMenu, memoryActions, relationContext, openMemoryCard };
}
