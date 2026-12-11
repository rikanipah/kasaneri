import { t } from '../core/i18n';
import { Transaction, type EditorState } from '@codemirror/state';
import { isolateHistory } from '@codemirror/commands';
import { EditorView, WidgetType } from '@codemirror/view';
import DOMPurify from 'dompurify';
import { formatAssetEmbed, type AssetEmbed } from '../core/image-occlusion';
import { attachmentCharacter, projectedOffset, type AttachmentObject } from '../core/attachment-document';
import type { Asset } from '../core/model';
import { webImageUrl } from '../core/web-image';
import { positionBox } from './image-occlusion';
import { renderer, renderFormula } from './editor-markdown';
import { destroyRenderedTable, editRenderedTable } from './editor-table';
import {
  assetInfo,
  attachmentField,
  discardedWidgets,
  editorMedia,
  mapAttachments,
  setAttachmentObjects,
  startAutomaticPlayback,
} from './editor-attachments';
import { setIcon } from './icons';

export interface AttachmentTarget {
  token: string;
  from: number;
  url: string;
  filename: string;
  assetId: string;
  isImage: boolean;
  isAudio?: boolean;
  readOnly?: boolean;
  masked: boolean;
  rename: (name: string) => void;
  removeReference: () => void;
}

export const indentationWidth = 4;
export function lastIndentGuideColumn(columns: number): number {
  return (Math.ceil(columns / indentationWidth) - 1) * indentationWidth;
}

export function externalUrl(value: string): string | null {
  if (!/^(?:https?|file):\/\//i.test(value)) return null;
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

export function decorateExternalLink(link: HTMLAnchorElement, url: string): void {
  link.removeAttribute('href');
  if (!link.title) link.title = url;
  link.dataset.editorLink = url;
  const marker = document.createElement('span');
  marker.className = 'external-link-mark';
  marker.textContent = '↗';
  marker.setAttribute('aria-hidden', 'true');
  link.append(marker);
}

export class TaskCheckbox extends WidgetType {
  constructor(
    readonly from: number,
    readonly checked: boolean,
    readonly readOnly: boolean,
  ) {
    super();
  }

  eq(other: TaskCheckbox): boolean {
    return this.from === other.from && this.checked === other.checked && this.readOnly === other.readOnly;
  }

  toDOM(view: EditorView): HTMLElement {
    const checkbox = view.dom.ownerDocument.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'md-task-checkbox';
    checkbox.checked = this.checked;
    checkbox.disabled = this.readOnly;
    checkbox.setAttribute('aria-label', t(this.checked ? '已完成任务' : '未完成任务'));
    checkbox.addEventListener('mousedown', event => event.preventDefault());
    checkbox.addEventListener('change', () => {
      if (view.state.readOnly) return;
      view.dispatch({
        changes: { from: this.from + 1, to: this.from + 2, insert: checkbox.checked ? 'x' : ' ' },
        userEvent: 'input.task',
      });
    });
    return checkbox;
  }
}

export class CodeBlockCopy extends WidgetType {
  constructor(
    readonly code: string,
    readonly language: string,
  ) {
    super();
  }

  eq(other: CodeBlockCopy): boolean {
    return this.code === other.code && this.language === other.language;
  }

  toDOM(view: EditorView): HTMLElement {
    const document = view.dom.ownerDocument;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'md-code-copy';
    if (this.language) {
      const label = document.createElement('span');
      label.className = 'md-code-language';
      label.textContent = this.language;
      button.append(label);
    }
    const glyph = document.createElement('span');
    button.append(glyph);
    const update = (label: string, iconName: 'copy' | 'check') => {
      button.title = label;
      button.setAttribute('aria-label', label);
      setIcon(glyph, iconName);
    };
    const reset = () => update(t('复制代码'), 'copy');
    let timer = 0;
    reset();
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(this.code);
        update(t('已复制'), 'check');
      } catch {
        update(t('复制失败'), 'copy');
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(reset, 1500);
    });
    return button;
  }
}

export function paintMathSelection(
  element: HTMLElement,
  state: EditorState,
  view?: EditorView,
  fallbackFrom?: number,
): void {
  let from = fallbackFrom ?? Number(element.dataset.mathFrom);
  const len = Number(element.dataset.mathLen);
  if (view && element.isConnected && Number.isFinite(len)) {
    try {
      const pos = view.posAtDOM(element);
      if (pos >= 0) from = pos + Number(element.dataset.mathLead || 0);
    } catch {}
  }
  const to = Number.isFinite(len) && len > 0 ? from + len : Number(element.dataset.mathTo);
  element.classList.toggle(
    'has-math-selection',
    state.selection.ranges.some(range => !range.empty && range.from < to && range.to > from),
  );
}

const pendingTables = new WeakMap<HTMLElement, { flush: () => void; cancel: () => void }>();
const localizedExternalImages = new Map<string, Promise<Asset | null>>();

export function flushPendingTableRows(wrapper: HTMLElement): void {
  pendingTables.get(wrapper)?.flush();
}

function decorateLinksIn(root: ParentNode): void {
  for (const link of root.querySelectorAll('a')) {
    const url = externalUrl(link.dataset.fileLink || link.getAttribute('href') || '');
    if (url) decorateExternalLink(link, url);
  }
}

export class RichWidget extends WidgetType {
  constructor(
    readonly type: 'math' | 'markdown' | 'media' | 'link' | 'external-image',
    readonly value: string,
    readonly onNavigate: (id: string) => void,
    readonly autoplay = false,
    readonly onImageContext?: (event: MouseEvent, attachment: AttachmentTarget) => void,
    readonly attachment?: AttachmentObject,
    readonly mediaReadOnly = false,
    readonly math?: {
      from: number;
      leadOffset?: number;
      block: boolean;
      indent: number;
      quoted: boolean;
      formula: string;
      editing: boolean;
      strong?: boolean;
    },
    readonly highlight?: { types: string[]; ids: string; prerequisiteIds: string },
    readonly tableFrom?: number,

    readonly editable = true,
  ) {
    super();
  }
  eq(other: RichWidget): boolean {
    return (
      this.type === other.type &&
      this.value === other.value &&
      this.autoplay === other.autoplay &&
      this.attachment?.at === other.attachment?.at &&
      this.attachment?.embed === other.attachment?.embed &&
      this.mediaReadOnly === other.mediaReadOnly &&
      this.editable === other.editable &&
      (this.math?.leadOffset ?? 0) === (other.math?.leadOffset ?? 0) &&
      this.math?.block === other.math?.block &&
      this.math?.indent === other.math?.indent &&
      this.math?.quoted === other.math?.quoted &&
      this.math?.formula === other.math?.formula &&
      this.math?.editing === other.math?.editing &&
      Boolean(this.math?.strong) === Boolean(other.math?.strong) &&
      this.highlight?.types.join(',') === other.highlight?.types.join(',') &&
      this.highlight?.ids === other.highlight?.ids &&
      this.highlight?.prerequisiteIds === other.highlight?.prerequisiteIds &&
      (this.tableFrom !== undefined) === (other.tableFrom !== undefined)
    );
  }
  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement(this.type === 'markdown' ? 'div' : 'span');
    wrapper.className = 'reading-rich reading-rich-' + this.type;
    if (this.type === 'math') {
      if (this.math?.strong) wrapper.classList.add('md-math-strong');
      if (this.math?.block) {
        wrapper.classList.add('reading-rich-math-block');
        wrapper.classList.toggle('is-formula-editing', this.math.editing);
        if (this.math.quoted) wrapper.classList.add('reading-rich-quoted-math');
        if (this.math.indent) {
          wrapper.classList.add('md-indented-math');
          wrapper.style.setProperty('--md-indent-size', String(this.math.indent));
          const lastGuide = lastIndentGuideColumn(this.math.indent);
          if (lastGuide >= 0) {
            wrapper.classList.add('md-indent-guide');
            wrapper.style.setProperty('--md-guide-last-column', String(lastGuide));
          }
        }
      }
      const display = this.math?.block === true;
      try {
        wrapper.innerHTML = renderFormula(this.math!.formula, display);
      } catch {
        const fallback = document.createElement('span');
        fallback.className = 'katex-error';
        fallback.textContent = this.value;
        wrapper.append(fallback);
      }
      if (this.math && !this.math.editing) {
        wrapper.dataset.mathFrom = String(this.math.from);
        wrapper.dataset.mathTo = String(this.math.from + this.value.length);
        wrapper.dataset.mathLead = String(this.math.leadOffset ?? 0);
        wrapper.dataset.mathLen = String(this.value.length);
        paintMathSelection(wrapper, view.state, view, this.math.from);
      }
      if (this.highlight && this.highlight.types.length) {
        const targets = this.math?.block
          ? wrapper.querySelectorAll<HTMLElement>('.katex-display > .katex > .katex-html,.katex-tag,.katex-error')
          : [wrapper];
        const { types, ids, prerequisiteIds } = this.highlight;
        const primaryType = types[types.length - 1];
        const background = [...types]
          .reverse()
          .map(kind => {
            const token = `var(--highlight-${kind}, var(--highlight-default))`;
            return `linear-gradient(${token}, ${token})`;
          })
          .join(', ');
        for (const target of targets) {
          target.classList.add('irtree-extracted', 'irtree-extracted-' + primaryType, 'math-highlight-run');
          target.style.setProperty('--math-highlight-paint', background);
          if (ids) target.dataset.anchorNodes = ids;
          if (prerequisiteIds) target.dataset.prerequisiteNodes = prerequisiteIds;
        }
      }
    } else if (this.type === 'markdown') {
      const lines = this.tableFrom !== undefined ? this.value.split('\n') : null;
      const INITIAL_TABLE_ROWS = 80;
      const CHUNK_TABLE_ROWS = 120;
      if (lines && lines.length > INITIAL_TABLE_ROWS + 4) {
        const header = lines[0] + '\n' + lines[1];
        const bodyLines = lines.slice(2);
        const initialMd = header + '\n' + bodyLines.slice(0, INITIAL_TABLE_ROWS).join('\n');
        const fragment = DOMPurify.sanitize(renderer.render(initialMd).trimEnd(), { RETURN_DOM_FRAGMENT: true });
        wrapper.replaceChildren(fragment);
        decorateLinksIn(wrapper);
        if (this.tableFrom !== undefined)
          editRenderedTable(wrapper, view, this.tableFrom, () => pendingTables.get(wrapper)?.flush());
        const table = wrapper.querySelector('table');
        const tbody = table?.tBodies[0];
        if (tbody) {
          let cursor = INITIAL_TABLE_ROWS;
          let observer: IntersectionObserver | null = null;
          let scrollCleanup: (() => void) | null = null;
          const colCount = Math.max(1, table.rows[0]?.cells.length || 1);
          const sentinel = document.createElement('tr');
          sentinel.className = 'md-table-sentinel';
          const td = document.createElement('td');
          td.colSpan = colCount;
          td.style.cssText = 'height:24px;opacity:0.55;text-align:center;font-size:12px;';
          td.textContent = `… (+${bodyLines.length - cursor})`;
          sentinel.append(td);
          tbody.append(sentinel);

          const cleanup = () => {
            if (observer) {
              observer.disconnect();
              observer = null;
            }
            if (scrollCleanup) {
              scrollCleanup();
              scrollCleanup = null;
            }
            if (sentinel.parentNode) sentinel.remove();
            pendingTables.delete(wrapper);
          };

          const appendChunk = (size: number) => {
            if (cursor >= bodyLines.length || discardedWidgets.has(wrapper)) {
              cleanup();
              return;
            }
            const slice = bodyLines.slice(cursor, cursor + size);
            cursor += slice.length;
            const chunkMd = header + '\n' + slice.join('\n');
            const chunkFrag = DOMPurify.sanitize(renderer.render(chunkMd).trimEnd(), { RETURN_DOM_FRAGMENT: true });
            const chunkBody = chunkFrag.querySelector('tbody');
            if (chunkBody) {
              decorateLinksIn(chunkBody);
              const rows = Array.from(chunkBody.children);
              for (const r of rows) tbody.insertBefore(r, sentinel);
            }
            if (cursor >= bodyLines.length) {
              cleanup();
              view.requestMeasure();
            } else {
              td.textContent = `… (+${bodyLines.length - cursor})`;
            }
          };

          if (typeof IntersectionObserver !== 'undefined') {
            observer = new IntersectionObserver(
              entries => {
                if (discardedWidgets.has(wrapper)) {
                  cleanup();
                  return;
                }
                if (entries.some(e => e.isIntersecting)) appendChunk(CHUNK_TABLE_ROWS);
              },
              { rootMargin: '600px 0px' },
            );
            observer.observe(sentinel);
          } else {
            const scrollEl = view.scrollDOM;
            const onScroll = () => {
              if (discardedWidgets.has(wrapper)) {
                cleanup();
                return;
              }
              const sRect = sentinel.getBoundingClientRect();
              const vRect = scrollEl.getBoundingClientRect();
              if (sRect.top <= vRect.bottom + 600) appendChunk(CHUNK_TABLE_ROWS);
            };
            scrollEl.addEventListener('scroll', onScroll, { passive: true });
            scrollCleanup = () => scrollEl.removeEventListener('scroll', onScroll);
          }

          pendingTables.set(wrapper, {
            flush: () => {
              while (cursor < bodyLines.length && !discardedWidgets.has(wrapper)) {
                appendChunk(bodyLines.length - cursor);
              }
              cleanup();
            },
            cancel: cleanup,
          });
        }
      } else {
        const fragment = DOMPurify.sanitize(renderer.render(this.value).trimEnd(), { RETURN_DOM_FRAGMENT: true });
        wrapper.replaceChildren(fragment);
        if (this.tableFrom !== undefined)
          editRenderedTable(wrapper, view, this.tableFrom, () => pendingTables.get(wrapper)?.flush());
        decorateLinksIn(wrapper);
      }
    } else if (this.type === 'link') {
      const match = this.value.match(/^\[\[([^|\]]+)(?:\|([^\]]*))?\]\]$/);
      const link = document.createElement('a');
      link.href = '#';
      link.textContent = match?.[2] || match?.[1] || this.value;
      link.onclick = event => {
        event.preventDefault();
        if (match) this.onNavigate(match[1]);
      };
      wrapper.append(link);
    } else if (this.type === 'external-image') {
      const match = /^!\[([^\]]*)\]\((?:<([^>]+)>|(.+))\)$/.exec(this.value);
      const alt = match?.[1] ?? '';
      const url = match?.[2] ?? match?.[3] ?? '';
      if (!url) return wrapper;
      wrapper.classList.add('reading-media', 'reading-image');
      const frame = document.createElement('span');
      frame.className = 'reading-image-frame';
      const image = document.createElement('img');
      image.loading = 'lazy';
      image.decoding = 'async';
      image.src = url;
      image.alt = alt;
      frame.append(image);
      wrapper.append(frame);
      if (!view.state.readOnly && this.editable && (webImageUrl(url) || /^data:image\//i.test(url))) {
        let pending = localizedExternalImages.get(url);
        if (!pending) {
          pending = window.reading
            .importWebImage(url)
            .then(assets => assets[0] ?? null)
            .catch(() => null);
          localizedExternalImages.set(url, pending);
        }
        void pending.then(asset => {
          if (!asset || discardedWidgets.has(wrapper) || !view.dom.isConnected || view.state.readOnly) return;
          let at = -1;
          try {
            const approx = view.posAtDOM(wrapper);
            const start = Math.max(0, approx - 8);
            const end = Math.min(view.state.doc.length, approx + this.value.length + 8);
            const idx = view.state.doc.sliceString(start, end).indexOf(this.value);
            if (idx >= 0) at = start + idx;
          } catch {}
          if (at < 0) at = view.state.doc.toString().indexOf(this.value);
          if (at < 0 || view.state.doc.sliceString(at, at + this.value.length) !== this.value) return;
          const change = { from: at, to: at + this.value.length, insert: attachmentCharacter };
          const changes = view.state.changes(change);
          const mapped = mapAttachments(view.state.field(attachmentField), changes);
          const nextObjects = [
            ...mapped,
            { at, embed: { assetId: asset.id, display: '', boxes: [], mask: null } },
          ].sort((a, b) => a.at - b.at);
          view.dispatch({
            changes,
            effects: setAttachmentObjects.of(nextObjects),
            userEvent: 'input.attachment',
            annotations: Transaction.addToHistory.of(false),
          });
        });
      }
    } else {
      const object = this.attachment;
      const embed = object?.embed;
      if (!object || !embed) return wrapper;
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
            view.state.field(attachmentField).find(entry => entry.at === object.at && entry.embed === embed);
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
            if (!item || !this.onImageContext) return;
            event.preventDefault();
            event.stopPropagation();
            const image = wrapper.querySelector('img');
            this.onImageContext(event, {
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
                width = Math.max(
                  64,
                  Math.min(4096, Math.round(original.width + (Math.abs(dx) >= Math.abs(dy) ? dx : dy))),
                );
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
                  Math.min(
                    4096,
                    Math.round(image.getBoundingClientRect().width) + (event.key === 'ArrowLeft' ? -20 : 20),
                  ),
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
              positionBox(mask, embed.mask);
              frame.append(image, mask);
              wrapper.append(frame);
            } else wrapper.append(image);
            wrapper.append(handle);
            handle.hidden = this.mediaReadOnly;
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
            if (this.autoplay) {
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
    const math = this.math;
    if (math) {
      const selectBody = () => {
        if (view.state.readOnly) return;
        let base = math.from;
        if (wrapper.isConnected) {
          try {
            const livePos = view.posAtDOM(wrapper);
            if (livePos >= 0) base = livePos + (math.leadOffset ?? 0);
          } catch {}
        }
        const delimiter = this.value.startsWith('\\') || this.value.startsWith('$$') ? 2 : 1;
        view.dispatch({
          selection: { anchor: base + delimiter, head: base + this.value.length - delimiter },
          userEvent: 'select.formula',
        });
        view.focus();
      };
      wrapper.onmousedown = event => {
        if (event.button === 0 && !event.shiftKey && !event.ctrlKey && !event.metaKey) event.preventDefault();
      };
      wrapper.onclick = event => {
        if (event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey) return;
        event.stopPropagation();
        selectBody();
      };
      if (math.block && this.editable) {
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'math-source-button';
        edit.textContent = '</>';
        edit.setAttribute('aria-label', t('编辑公式源码'));
        edit.onclick = event => {
          event.stopPropagation();
          selectBody();
        };
        wrapper.append(edit);
      }
    }
    if (['link', 'media'].includes(this.type)) wrapper.addEventListener('mousedown', event => event.stopPropagation());
    return wrapper;
  }
  coordsAt(dom: HTMLElement, pos: number) {
    if (this.tableFrom === undefined) return null;
    const rows = dom.querySelector('table')?.rows;
    if (!rows?.length) return null;
    const first = pos === 0;
    const cells = rows[first ? 0 : rows.length - 1].cells;
    const cell = cells[first ? 0 : cells.length - 1];
    if (!cell) return null;
    const rect = cell.getBoundingClientRect();
    const viewport = dom.getBoundingClientRect();
    const x = Math.max(viewport.left, Math.min(viewport.right - 1, first ? rect.left + 1 : rect.right - 1));
    return { left: x, right: x, top: rect.top, bottom: rect.bottom };
  }
  ignoreEvent(_event: Event): boolean {
    return ['link', 'media', 'external-image'].includes(this.type) || this.tableFrom !== undefined;
  }
  destroy(dom: HTMLElement): void {
    discardedWidgets.add(dom);
    pendingTables.get(dom)?.cancel();
    if (this.tableFrom !== undefined) destroyRenderedTable(dom);
    for (const media of dom.querySelectorAll('audio,video')) {
      const player = media as HTMLMediaElement;
      player.pause();
    }
    for (const image of dom.querySelectorAll('img')) image.removeAttribute('src');
  }
}
