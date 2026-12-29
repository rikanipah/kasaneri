/** 富媒体挂件类壳：类型分派渲染、表格坐标与事件忽略策略。 */
import { t } from '../../../core/i18n';
import { Transaction } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import { attachmentCharacter, type AttachmentObject } from '../../../core/attachment-document';
import { webImageUrl } from '../../../core/web-image';
import { attachmentField, discardedWidgets, mapAttachments, setAttachmentObjects } from '../attachments';
import { localizedExternalImages } from './external-links';
import { renderMathContent } from './math-renderer';
import { renderMarkdownContent } from './markdown-renderer';
import { renderMediaContent } from './media-renderer';
import { destroyRenderedTable } from './table';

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

/** 公式挂件规格（渲染分支与 eq 比较共用）。 */
export interface MathWidgetSpec {
  from: number;
  leadOffset?: number;
  block: boolean;
  indent: number;
  quoted: boolean;
  formula: string;
  editing: boolean;
  strong?: boolean;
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
    readonly math?: MathWidgetSpec,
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
      renderMathContent(wrapper, view, this.math!, this.value, this.highlight);
    } else if (this.type === 'markdown') {
      renderMarkdownContent(wrapper, view, this.value, this.tableFrom);
      const table = this.highlight && wrapper.querySelector('table');
      if (table && this.highlight) {
        const { types, ids, prerequisiteIds } = this.highlight;
        table.classList.add('irtree-extracted', 'irtree-extracted-' + types[types.length - 1]);
        if (ids) table.dataset.anchorNodes = ids;
        if (prerequisiteIds) table.dataset.prerequisiteNodes = prerequisiteIds;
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
      renderMediaContent(
        wrapper,
        view,
        this.attachment?.embed,
        this.attachment?.at ?? -1,
        this.autoplay,
        this.mediaReadOnly,
        this.onImageContext,
      );
    }
    const math = this.math;
    if (math) {
      const selectBody = () => {
        if (view.state.readOnly || !wrapper.isConnected) return;
        let base: number;
        try {
          const livePos = view.posAtDOM(wrapper);
          // 展开源码后，块预览挂在闭合标记之后；折叠时挂件替换整个区间，起点可能含缩进或引用。
          base = math.editing ? livePos - this.value.length : livePos + (math.leadOffset ?? 0);
        } catch {
          return;
        }
        if (base < 0 || view.state.sliceDoc(base, base + this.value.length) !== this.value) return;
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
    if (this.editable) {
      const grid = dom.querySelector('table')!.getBoundingClientRect();
      const { left, top, bottom } = dom.getBoundingClientRect();
      const height = parseFloat(getComputedStyle(dom).lineHeight) || 20;
      const gap = Math.max(grid.top - top, bottom - grid.bottom);
      const y = first ? grid.top - gap - height : grid.bottom + gap;
      return { left, right: left, top: y, bottom: y + height };
    }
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
    if (this.tableFrom !== undefined) destroyRenderedTable(dom);
    for (const media of dom.querySelectorAll('audio,video')) {
      const player = media as HTMLMediaElement;
      player.pause();
    }
    for (const image of dom.querySelectorAll('img')) image.removeAttribute('src');
  }
}
