/** 附件挂件渲染：图片缩放、音视频播放、右键菜单与嵌入更新。 */
import { t } from '../../../core/i18n';
import { isolateHistory } from '@codemirror/commands';
import { formatAssetEmbed, type AssetEmbed } from '../../../core/image-occlusion';
import { projectedOffset } from '../../../core/attachment-document';
import { positionBox } from '../../primitives';
import {
  assetInfo,
  attachmentField,
  discardedWidgets,
  editorMedia,
  setAttachmentObjects,
  startAutomaticPlayback,
} from '../attachments';
import type { AttachmentTarget } from './rich-widget';

/** 媒体分支渲染：资产加载后按 mime 类型分派图片/音视频/文件链接。 */
export function renderMediaContent(
  wrapper: HTMLElement,
  view: import('@codemirror/view').EditorView,
  embed: AssetEmbed | undefined,
  objectAt: number,
  autoplay: boolean,
  mediaReadOnly: boolean,
  onImageContext?: (event: MouseEvent, attachment: AttachmentTarget) => void,
): void {
  if (!embed) return;
  wrapper.classList.add('reading-media');
  wrapper.textContent = '';
  wrapper.style.minHeight = '22px';
  const id = embed.assetId;
  assetInfo(id)
    .then(asset => {
      if (discardedWidgets.has(wrapper)) return;
      if (!asset) {
        wrapper.textContent = t('附件缺失');
        return;
      }
      wrapper.replaceChildren();
      const url = window.reading.mediaUrl(id),
        filename = embed.name || asset.filename;
      const isImage = asset.mime.startsWith('image/');
      const current = () =>
        !discardedWidgets.has(wrapper) &&
        view.dom.isConnected &&
        !view.state.readOnly &&
        view.state.field(attachmentField).find(entry => entry.at === objectAt && entry.embed === embed);
      const updateEmbed = (patch: Partial<AssetEmbed>) => {
        const item = current();
        if (!item) return;
        const objects = view.state
          .field(attachmentField)
          .map(entry => (entry === item ? { ...entry, embed: { ...embed, ...patch } } : entry));
        view.dispatch({
          effects: setAttachmentObjects.of(objects),
          userEvent: 'input.attachment',
          annotations: isolateHistory.of('full'),
        });
      };
      wrapper.oncontextmenu = event => {
        const item = current();
        if (!item || !onImageContext) return;
        event.preventDefault();
        event.stopPropagation();
        const image = wrapper.querySelector('img');
        onImageContext(event, {
          from: projectedOffset(view.state.field(attachmentField), item.at),
          token: formatAssetEmbed(embed),
          url: image?.src || url,
          filename,
          assetId: id,
          isImage,
          isAudio: asset.mime.startsWith('audio/'),
          readOnly: view.state.readOnly,
          masked: !!embed.mask,
          rename: name => {
            const next = name.trim();
            if (next && next !== filename) updateEmbed({ name: next });
          },
          removeReference: () => {
            if (!current()) return;
            view.dispatch({
              changes: { from: item.at, to: item.at + 1 },
              selection: { anchor: item.at },
              userEvent: 'delete',
              annotations: isolateHistory.of('full'),
            });
            view.focus();
          },
        });
      };
      if (isImage) {
        const image = document.createElement('img');
        const requestedWidth = Number(embed.display.match(/^\d+/)?.[0]) || 0;
        image.loading = 'lazy';
        image.decoding = 'async';
        image.src = url + '?preview=' + (requestedWidth > 1600 ? 3200 : 1600);
        image.alt = filename;
        image.draggable = false;
        image.onload = () => view.requestMeasure();
        const savedWidth = embed.display.match(/^(\d+)(?:x\d+)?$/)?.[1];
        if (savedWidth) image.style.width = savedWidth + 'px';
        const commitWidth = (width: number) => {
          if (String(width) !== embed.display) updateEmbed({ display: String(width) });
        };
        const handle = document.createElement('button');
        handle.className = 'image-resize-handle';
        handle.setAttribute('aria-label', t('拖动调整图片大小'));
        handle.onpointerdown = event => {
          if (event.button !== 0 || view.state.readOnly) return;
          event.preventDefault();
          event.stopPropagation();
          handle.setPointerCapture(event.pointerId);
          if (!current()) return;
          const original = image.getBoundingClientRect(),
            x = event.clientX,
            y = event.clientY;
          let width = Math.round(original.width);
          wrapper.classList.add('is-resizing');
          const move = (move: PointerEvent) => {
            if (move.pointerId !== event.pointerId) return;
            const dx = move.clientX - x,
              dy = (move.clientY - y) * (image.naturalWidth / (image.naturalHeight || 1));
            width = Math.max(64, Math.min(4096, Math.round(original.width + (Math.abs(dx) >= Math.abs(dy) ? dx : dy))));
            image.style.width = width + 'px';
          };
          const finish = () => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
            window.removeEventListener('blur', finish);
            wrapper.classList.remove('is-resizing');
            commitWidth(width);
          };
          window.addEventListener('pointermove', move);
          window.addEventListener('pointerup', finish);
          window.addEventListener('pointercancel', finish);
          window.addEventListener('blur', finish);
        };
        handle.onkeydown = event => {
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          commitWidth(
            Math.max(
              64,
              Math.min(4096, Math.round(image.getBoundingClientRect().width) + (event.key === 'ArrowLeft' ? -20 : 20)),
            ),
          );
        };
        wrapper.classList.add('reading-image');
        if (embed.mask) {
          const frame = document.createElement('span');
          frame.className = 'reading-image-frame';
          const mask = document.createElement('span');
          mask.className = 'reading-image-mask';
          mask.setAttribute('aria-hidden', 'true');
          positionBox(mask, embed.mask as never);
          frame.append(image, mask);
          wrapper.append(frame);
        } else wrapper.append(image);
        wrapper.append(handle);
        handle.hidden = mediaReadOnly;
      } else if (asset.mime.startsWith('audio/') || asset.mime.startsWith('video/')) {
        const tag = asset.mime.startsWith('audio/') ? 'audio' : 'video';
        let mediaCache = editorMedia.get(view);
        if (!mediaCache) {
          mediaCache = new Map();
          editorMedia.set(view, mediaCache);
        }
        let media = mediaCache.get(asset.id);
        if (!media || media.tagName.toLowerCase() !== tag) {
          media = document.createElement(tag);
          media.controls = true;
          media.preload = 'metadata';
          media.src = url;
          if (media instanceof HTMLVideoElement) {
            media.style.width = '640px';
            media.style.aspectRatio = '16 / 9';
          }
          media.onloadedmetadata = () => view.requestMeasure();
          mediaCache.set(asset.id, media);
          if (mediaCache.size > 24) mediaCache.delete(mediaCache.keys().next().value!);
        }
        const expanded = media.dataset.expanded === '1';
        media.controls = expanded;
        if (!expanded) {
          const play = document.createElement('button');
          play.type = 'button';
          play.className = 'media-play';
          play.textContent = '▶';
          play.title = t('播放 / 重播（点开可调进度）');
          play.onclick = event => {
            event.stopPropagation();
            media!.dataset.expanded = '1';
            media!.controls = true;
            play.remove();
            const result = media!.play?.();
            if (result) void result.catch(() => {});
          };
          wrapper.append(play);
        }
        wrapper.append(media);
        if (autoplay) {
          media.dataset.autoPlayback = '';
          startAutomaticPlayback(media);
        }
      } else {
        const link = document.createElement('a');
        link.textContent = filename;
        link.href = url;
        link.download = filename;
        wrapper.append(link);
      }
      view.requestMeasure();
    })
    .catch(() => {
      wrapper.textContent = t('附件载入失败');
    });
}
