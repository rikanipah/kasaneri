/** 工作区外围界面控件：卡片状态徽章、自定义样式、提示条、筛选浮层遮罩与字号缩放。 */
import { EditorView } from '@codemirror/view';
import { t } from '../../core/i18n';
import type { CardFlags } from './session';
import type { Draft } from '../primitives';

export function renderCardStateBadge(draft: Draft | null, flags: CardFlags | undefined): void {
  const badge = document.getElementById('card-state-badge');
  if (!badge) return;
  const id = draft?.note.id;
  const isCard = draft?.note.kind === 'cloze';
  if (flags?.hold) {
    badge.hidden = false;
    badge.textContent = t('留存判定');
    badge.title = t('留存判定：暂存点，可在浏览卡片里取消或删除');
    return;
  }
  if (flags?.buried || !id) {
    badge.hidden = true;
    badge.textContent = '';
    return;
  }
  if (flags?.dismissed) {
    badge.hidden = false;
    badge.textContent = t('已完成');
    badge.title = t('这张卡片已完成：保留内容，不再出现在待办队列');
    return;
  }
  if (isCard) {
    if (flags?.reviewEnabled !== false || flags?.pushEnabled === false || flags?.reviewed) {
      badge.hidden = true;
      badge.textContent = '';
      return;
    }
    badge.textContent = t('待办中');
    badge.title = t('这张检测卡在待办队列里（复习尚未开启）');
    badge.hidden = false;
    return;
  }
  badge.hidden = true;
  badge.textContent = '';
}

export function applyCustomCss(css: string | undefined): void {
  const text = (css || '').trim();
  let style = document.getElementById('custom-css') as HTMLStyleElement | null;
  if (!text) {
    style?.remove();
    return;
  }
  if (!style) {
    style = document.createElement('style');
    style.id = 'custom-css';
    document.head.append(style);
  }
  style.textContent = text;
}

export function flashCardNotice(text: string): void {
  const existing = document.getElementById('card-notice-flash');
  if (existing) existing.remove();
  const notice = document.createElement('div');
  notice.id = 'card-notice-flash';
  notice.className = 'card-notice-flash';
  notice.textContent = text;
  document.body.append(notice);
  setTimeout(() => notice.remove(), 3200);
}

export function applyViewsFontSize(views: EditorView[], size: number, origin?: MouseEvent): void {
  const view = origin && views.find(item => origin.target instanceof Node && item.dom.contains(origin.target));
  const pos = view && origin ? view.posAtCoords({ x: origin.clientX, y: origin.clientY }) : null;
  const top = view && pos !== null ? view.coordsAtPos(pos)?.top : undefined;
  document.documentElement.style.setProperty('--text-size', size + 'px');
  for (const editor of views) editor.requestMeasure();
  if (view && pos !== null && top !== undefined) {
    const margin = Math.max(0, top - view.scrollDOM.getBoundingClientRect().top);
    view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: margin }) });
  }
}

export function bindFilterPopoverBackdrop(): void {
  const backdrop = document.getElementById('filter-backdrop');
  const popovers = ['directory-filters', 'memory-filters']
    .map(id => document.getElementById(id))
    .filter((item): item is HTMLElement => !!item);
  if (!backdrop || !popovers.length) return;
  const close = () => {
    for (const popover of popovers) if (popover.matches(':popover-open')) popover.hidePopover();
  };
  const sync = (event?: Event) => {
    const open =
      popovers.some(popover => popover.matches(':popover-open')) ||
      (event as (Event & { newState?: string }) | undefined)?.newState === 'open';
    if (!open) {
      backdrop.hidden = true;
      return;
    }
    requestAnimationFrame(() => {
      if (popovers.some(popover => popover.matches(':popover-open'))) backdrop.hidden = false;
    });
  };
  for (const popover of popovers) popover.addEventListener('toggle', event => sync(event));
  backdrop.addEventListener('pointerdown', event => {
    event.preventDefault();
    event.stopPropagation();
  });
  backdrop.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    close();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') close();
  });
}
