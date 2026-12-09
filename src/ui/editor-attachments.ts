import { MapMode, StateEffect, StateField, type ChangeDesc } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { Asset } from '../core/model';
import type { AttachmentObject } from '../core/attachment-document';

/**
 * 编辑器的附件状态：正文里的附件占位（`AttachmentObject[]`）与附件信息的读取缓存。
 * 从 ui/editor.ts 拆出来，供内嵌渲染（widget）和编辑器本体共用，避免两边互相 import。
 */

const assets = new Map<string, Promise<Asset>>();

export const discardedWidgets = new WeakSet<HTMLElement>();

export const editorMedia = new WeakMap<EditorView, Map<string, HTMLMediaElement>>();
const autoplayStarted = new WeakSet<HTMLMediaElement>();

export function startAutomaticPlayback(media: HTMLMediaElement): void {
  const visible = () => media.isConnected && !media.closest('.is-answer-hidden');
  if (!visible() || autoplayStarted.has(media)) return;
  autoplayStarted.add(media);
  void media.play().catch(() => {
    if (visible())
      media.addEventListener(
        'canplay',
        () => {
          if (visible()) void media.play().catch(() => {});
        },
        { once: true },
      );
  });
}

export function resetAutoplay(media: HTMLMediaElement): void {
  autoplayStarted.delete(media);
}

export function mapAttachments(objects: AttachmentObject[], changes: ChangeDesc): AttachmentObject[] {
  if (changes.empty || !objects.length) return objects;
  return objects.flatMap(object => {
    const at = changes.mapPos(object.at, 1, MapMode.TrackAfter);
    return at === null ? [] : at === object.at ? [object] : [{ ...object, at }];
  });
}

export const setAttachmentObjects = StateEffect.define<AttachmentObject[]>({ map: mapAttachments });

export const attachmentField = StateField.define<AttachmentObject[]>({
  create: () => [],
  update: (objects, tr) => {
    const replacement = tr.effects.find(effect => effect.is(setAttachmentObjects));
    return replacement?.value ?? mapAttachments(objects, tr.changes);
  },
  toJSON: objects => objects,
  fromJSON: value => (Array.isArray(value) ? value : []),
});

export function assetInfo(id: string): Promise<Asset> {
  let result = assets.get(id);
  if (!result) {
    result = window.reading.request<Asset>('asset', { id });
    assets.set(id, result);
    if (assets.size > 512) assets.delete(assets.keys().next().value!);
  }
  return result;
}
