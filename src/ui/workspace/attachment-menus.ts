/** 编辑器插入菜单、附件重命名/复制/打开菜单及图片遮挡编辑入口。 */
import { t } from '../../core/i18n';
import { parseAssetEmbed } from '../../core/image-occlusion';
import type { ImageOcclusionRequest, Material } from '../../core/model';
import { arrangeContextMenu } from '../preferences';
import { editImageOcclusion, markMenuTones, positionMenu } from '../primitives';
import type { CardMenus, CardMenusDeps } from './card-menus-deps';

export function createAttachmentMenus(
  groupedDeps: CardMenusDeps,
): Pick<CardMenus, 'showEditorInsertMenu' | 'showAttachmentMenu' | 'showWorkspaceAttachmentMenu'> {
  const deps = {
    ...groupedDeps.services,
    ...groupedDeps.state,
    ...groupedDeps.views,
    refreshOcclusionViews: groupedDeps.refresh.occlusionViews,
  };
  const menuElement = () => document.getElementById('context-menu') as HTMLElement;

  const showEditorInsertMenu: CardMenus['showEditorInsertMenu'] = (event, attachment, fileLink, addReadingPoint) => {
    const menu = menuElement();
    menu.replaceChildren();
    const items: Array<readonly [string, () => void]> = [
      ['插入附件…', attachment],
      ['插入外部文件链接…', fileLink],
    ];
    if (addReadingPoint) items.push(['添加阅读点', addReadingPoint]);
    for (const [label, action] of items) {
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
    input.onkeydown = keyEvent => {
      if (keyEvent.isComposing || keyEvent.key !== 'Enter') return;
      keyEvent.preventDefault();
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

  return { showEditorInsertMenu, showAttachmentMenu, showWorkspaceAttachmentMenu };
}
