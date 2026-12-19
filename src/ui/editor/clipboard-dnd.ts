/** 编辑器附件插入、拖拽识别与剪贴板对象复制粘贴。 */
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import {
  attachmentCharacter,
  readLegacyDocument,
  validAttachmentDocument,
  type AttachmentDocument,
  type AttachmentObject,
} from '../../core/attachment-document';
import type { AssetEmbed, ImageBox } from '../../core/image-occlusion';
import type { Asset } from '../../core/model';
import { webImageUrl } from '../../core/web-image';
import { attachmentField, mapAttachments, setAttachmentObjects } from './attachments';
import { expanded, sourceAttachments } from './source-attachments';
import { clipboardAttachmentType } from './core-setup';
import { beginEditorInput } from './write-hold';

export interface EditorClipboardHost {
  view: EditorView;
  isDestroyed: () => boolean;
  onAttachments: (files: File[]) => Promise<Asset[]>;
  onError: (message: string) => void;
}

export function droppedImageSource(transfer: DataTransfer | null): string | null {
  if (!transfer) return null;
  const template = document.createElement('template');
  template.innerHTML = transfer.getData('text/html');
  const image = template.content.querySelector('img');
  const source = image?.getAttribute('src')?.trim();
  const uri = transfer
    .getData('text/uri-list')
    .split(/\r?\n/)
    .find(line => line.trim() && !line.startsWith('#'))
    ?.trim();
  if (source && (webImageUrl(source) || /^data:image\//i.test(source))) return source;
  if (uri && (webImageUrl(uri) || /^data:image\//i.test(uri))) return uri;
  return image ? source || 'unsupported-image' : null;
}

function projectImageBox(box: ImageBox): ImageBox {
  return { id: box.id, x: box.x, y: box.y, width: box.width, height: box.height };
}

function projectAssetEmbed(embed: AssetEmbed): AssetEmbed {
  const projected: AssetEmbed = {
    assetId: embed.assetId,
    display: embed.display,
    boxes: embed.boxes.map(projectImageBox),
    mask: embed.mask ? projectImageBox(embed.mask) : null,
  };
  if (embed.name !== undefined) projected.name = embed.name;
  return projected;
}

function projectAttachmentObject(entry: AttachmentObject, offset = 0): AttachmentObject {
  return {
    at: entry.at + offset,
    embed: projectAssetEmbed(entry.embed),
  };
}

function projectAttachmentDocument(document: AttachmentDocument): AttachmentDocument {
  return {
    text: document.text,
    objects: document.objects.map(entry => projectAttachmentObject(entry, 0)),
  };
}

export function insertDocumentIntoEditor(
  view: EditorView,
  from: number,
  to: number,
  document: AttachmentDocument,
): void {
  const state = view.state;
  const sanitized = state.facet(sourceAttachments) ? expanded(document) : projectAttachmentDocument(document);
  const changes = state.changes({ from, to, insert: sanitized.text });
  const objects = mapAttachments(state.field(attachmentField), changes)
    .concat(sanitized.objects.map(entry => projectAttachmentObject(entry, from)))
    .sort((a, b) => a.at - b.at);
  view.dispatch({
    changes,
    effects: setAttachmentObjects.of(objects),
    selection: { anchor: from + sanitized.text.length },
    userEvent: 'input.paste',
    annotations: isolateHistory.of('full'),
  });
}

export async function insertAttachmentsIntoEditor(
  host: EditorClipboardHost,
  load: () => Promise<Asset[]>,
  from: number,
  to: number,
  replace: boolean,
): Promise<void> {
  if (host.isDestroyed() || host.view.state.readOnly) return;
  const before = host.view.state.doc;
  const finish = beginEditorInput(host.view);
  try {
    const filesInLibrary = await load();
    if (host.isDestroyed() || host.view.state.readOnly || !filesInLibrary.length) return;
    if (host.view.state.doc !== before) {
      const selection = host.view.state.selection.main;
      from = replace ? selection.from : selection.head;
      to = replace ? selection.to : selection.head;
    }
    const insert = '\n' + filesInLibrary.map(() => attachmentCharacter).join('\n') + '\n';
    const objects = filesInLibrary.map((asset, index) => ({
      at: index * 2 + 1,
      embed: { assetId: asset.id, display: '', boxes: [], mask: null },
    }));
    insertDocumentIntoEditor(host.view, from, to, { text: insert, objects });
    host.view.focus();
  } catch (error) {
    host.onError(error instanceof Error ? error.message : String(error));
  } finally {
    finish();
  }
}

export async function insertFileLinkIntoEditor(host: EditorClipboardHost, at: number): Promise<void> {
  if (host.isDestroyed() || host.view.state.readOnly) return;
  const before = host.view.state.doc;
  const finish = beginEditorInput(host.view);
  try {
    const file = await window.reading.request<{ name: string; url: string } | null>('pickFileLink');
    if (!file || host.isDestroyed() || host.view.state.readOnly) return;
    if (host.view.state.doc !== before) at = host.view.state.selection.main.head;
    const name = file.name.replace(/[\r\n]/g, ' ').replace(/[\\[\]`*_~!<&]/g, '\\$&');
    const insert = '[' + name + '](<' + file.url + '>)';
    host.view.dispatch({
      changes: { from: at, insert },
      selection: { anchor: at + insert.length },
      userEvent: 'input',
    });
    host.view.focus();
  } catch (error) {
    host.onError(error instanceof Error ? error.message : String(error));
  } finally {
    finish();
  }
}

export function pickEditorAttachments(host: EditorClipboardHost, at: number): void {
  if (host.isDestroyed() || host.view.state.readOnly) return;
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  input.addEventListener(
    'change',
    () => {
      const files = Array.from(input.files || []);
      input.remove();
      if (files.length) void insertAttachmentsIntoEditor(host, () => host.onAttachments(files), at, at, false);
    },
    { once: true },
  );
  input.addEventListener('cancel', () => input.remove(), { once: true });
  document.body.append(input);
  input.click();
}

export function copyEditorObjects(view: EditorView, event: ClipboardEvent, cut: boolean): boolean {
  const state = view.state,
    { from, to } = state.selection.main;
  const objects = state
    .field(attachmentField)
    .filter(entry => entry.at >= from && entry.at < to)
    .map(entry => projectAttachmentObject(entry, -from));
  if (!event.clipboardData) return false;
  const text = state.doc.sliceString(from, to);
  if (!objects.length) return false;
  event.preventDefault();
  event.clipboardData.setData('text/plain', text.replaceAll(attachmentCharacter, ''));
  event.clipboardData.setData(clipboardAttachmentType, JSON.stringify({ text, objects }));
  if (cut && !state.readOnly)
    view.dispatch({ changes: { from, to }, userEvent: 'delete.cut', annotations: isolateHistory.of('full') });
  return true;
}

export function pasteEditorObjects(view: EditorView, event: ClipboardEvent): boolean {
  if (view.state.readOnly) return false;
  const raw = event.clipboardData?.getData(clipboardAttachmentType);
  let document: AttachmentDocument | null = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as AttachmentDocument;
      if (validAttachmentDocument(parsed)) document = projectAttachmentDocument(parsed);
    } catch {}
  }
  if (!document) {
    const plain = event.clipboardData?.getData('text/plain') || '';
    if (plain.includes('![[asset:')) {
      const parsed = readLegacyDocument(plain);
      if (parsed.objects.length) document = parsed;
    }
  }
  if (!document) return false;
  event.preventDefault();
  const { from, to } = view.state.selection.main;
  insertDocumentIntoEditor(view, from, to, document);
  return true;
}
