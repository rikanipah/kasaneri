/** 编辑器附件动作：插入附件/文件链接/剪贴板复制粘贴的薄封装。 */
import type { EditorView } from '@codemirror/view';
import type { Asset } from '../../core/model';
import {
  copyEditorObjects,
  droppedImageSource,
  insertAttachmentsIntoEditor,
  insertFileLinkIntoEditor,
  pasteEditorObjects,
  pickEditorAttachments,
  type EditorClipboardHost,
} from './clipboard-dnd';

/** 剪贴板宿主构造：视图 + 销毁状态 + 附件/错误回调。 */
export function createClipboardHost(
  view: EditorView,
  destroyed: () => boolean,
  onAttachments: (files: File[]) => Promise<Asset[]>,
  onError: (message: string) => void,
): EditorClipboardHost {
  return { view, isDestroyed: destroyed, onAttachments, onError };
}

/** 从 DataTransfer 提取拖入图片源（HTML data URL 或 uri-list）。 */
export function readDroppedImage(transfer: DataTransfer | null): string | null {
  return droppedImageSource(transfer);
}

/** 处理拖入/选择的文件：选区替换并插入附件。 */
export function handleFilesAction(
  view: EditorView,
  files: FileList | null | undefined,
  event: Event,
  onAttachments: (files: File[]) => Promise<Asset[]>,
): boolean {
  if (view.state.readOnly || !files?.length) return false;
  event.preventDefault();
  const { from, to } = view.state.selection.main;
  void insertAttachmentsIntoEditor(
    createClipboardHost(
      view,
      () => false,
      onAttachments,
      () => {},
    ),
    () => onAttachments(Array.from(files)),
    from,
    to,
    true,
  );
  return true;
}

/** 插入附件：load 异步取附件，选区替换插入。 */
export function insertAttachmentsIntoEditorAction(
  host: EditorClipboardHost,
  load: () => Promise<Asset[]>,
  from: number,
  to: number,
  replace: boolean,
): Promise<void> {
  return insertAttachmentsIntoEditor(host, load, from, to, replace);
}

/** 插入附件：load 异步取附件，选区替换插入。 */
export function insertFilesAction(
  view: EditorView,
  onAttachments: (files: File[]) => Promise<Asset[]>,
  load: () => Promise<Asset[]>,
  from: number,
  to: number,
  replace: boolean,
): Promise<void> {
  return insertAttachmentsIntoEditor(
    createClipboardHost(
      view,
      () => false,
      onAttachments,
      () => {},
    ),
    load,
    from,
    to,
    replace,
  );
}

/** 选附件（系统选择器）并插入。 */
export function pickAttachments(view: EditorView, host: EditorClipboardHost, at: number): void {
  pickEditorAttachments(host, at);
}

/** 插入文件链接（选择文件并生成链接语法）。 */
export function insertFileLinkAction(view: EditorView, host: EditorClipboardHost, at: number): Promise<void> {
  return insertFileLinkIntoEditor(host, at);
}

/** 复制/剪切选区附件到剪贴板。 */
export function copyObjects(view: EditorView, event: ClipboardEvent, cut: boolean): boolean {
  return copyEditorObjects(view, event, cut);
}

/** 粘贴剪贴板附件到光标处。 */
export function pasteObjects(view: EditorView, event: ClipboardEvent): boolean {
  return pasteEditorObjects(view, event);
}
