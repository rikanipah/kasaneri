import { t } from '../core/i18n';
import { projectDocument, type AttachmentDocument } from '../core/attachment-document';
import type { Anchor, Material, StudySnapshot, TreeNode } from '../core/model';
import type { UndoEntry } from './undo-stack';

/** 新建/重命名卡片这一层要调的界面动作。 */
export type NodeActionsDeps = {
  ask: (heading: string, initial: string, description?: string) => Promise<string | null>;
  request: <T = any>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  save: () => Promise<void>;
  open: (id: string, source?: Anchor, force?: boolean) => Promise<void>;
  breadcrumbs: (note: Material) => Promise<void>;
  emptyWorkspace: (text: string) => void;
  tree: {
    refresh(ids: Array<string | null>, extra?: string): Promise<void>;
    reveal(id: string): Promise<void>;
    update(node: TreeNode): void;
  };
  browser: { visible: boolean; close(): Promise<void>; refresh(): void; showCreated(id: string): Promise<void> };
  session: { study: StudySnapshot | null; present(): Promise<void>; applyPresentation(): void };
  currentCardId: () => string | null;
  currentNote: () => Material | null;
  focusEditor: () => void;
  getDraft: (id: string) => { note: Material } | undefined;
  forgetDraft: (id: string) => void;
  recordUndo: (entry: UndoEntry) => void;
  refreshAnchors: () => Promise<void>;
  refreshRelations: () => Promise<void>;
  refreshCounts: () => Promise<void>;
  activeFolderId: () => string | null;
  setActiveFolder: (id: string | null) => void;
};

async function safeParentId(
  deps: NodeActionsDeps,
  id: string | null | undefined,
  kind: 'folder' | 'topic' | 'material' | 'cloze',
): Promise<string | null> {
  if (!id) return kind === 'folder' ? null : 'folder:unfiled';
  const parent = await deps.request<Material | null>('get', { id }).catch(() => null);
  if (parent && (kind !== 'folder' || parent.kind === 'folder')) return parent.id;
  return kind === 'folder' ? null : 'folder:unfiled';
}

export async function newNode(
  deps: NodeActionsDeps,
  kind: 'folder' | 'topic' | 'material' | 'cloze',
  parentId: string | null,
  content?: string | AttachmentDocument,
  anchor?: { from: number; to: number; section: 'question' | 'answer'; revision: number },
  { wrapId, stayInBrowser }: { jump?: boolean; wrapId?: string; stayInBrowser?: boolean } = {},
): Promise<void> {
  const title = kind === 'folder' ? await deps.ask(t('新建文件夹'), '') : '';
  if (kind === 'folder' && !title) return;
  if (kind !== 'folder' && deps.browser.visible && !stayInBrowser) await deps.browser.close();
  await deps.enqueue(async () => {
    await deps.save();

    const target = await safeParentId(deps, parentId, kind);

    const useAnchor = anchor && target === parentId;
    const body =
      typeof content === 'object'
        ? { content: projectDocument(content), documents: { content, answer: { text: '', objects: [] } } }
        : { content };
    const { node } = await deps.request<{ node: Material }>('create', {
      parentId: target,
      kind,
      ...body,
      ...(title ? { title } : {}),
      ...(useAnchor ? anchor : {}),
      wrapId,
    });
    if (wrapId) {
      deps.recordUndo({
        run: async applied => {
          await deps.save();
          await deps.request('restoreMove', { id: wrapId, parentId: target, expectedParentId: node.id });
          await deps.request('undoCreation', { id: node.id });
          applied();
          deps.forgetDraft(node.id);
          await deps.tree.refresh([target, wrapId]);
          await deps.open(wrapId, undefined, true);
          await deps.refreshCounts();
        },
      });
    } else recordCreation(deps, node);
    await deps.tree.refresh([target], parentId && parentId !== 'folder:unfiled' ? parentId : undefined);
    if (kind === 'folder') {
      deps.setActiveFolder(node.id);
      await deps.tree.reveal(node.id);
    } else if (stayInBrowser && deps.browser.visible) {
      await deps.browser.showCreated(node.id);
    } else {
      await deps.open(node.id);
      deps.focusEditor();
    }
    await deps.refreshCounts();
    deps.session.applyPresentation();
  });
}

export async function createTopicInDefaultFolder(
  deps: NodeActionsDeps,
  content?: string | AttachmentDocument,
): Promise<void> {
  let parentId: string | null = null;
  try {
    const saved = await deps.request<{ folderId?: string } | null>('settingGet', { key: 'defaultTopicFolder' });
    parentId = saved?.folderId || null;
  } catch {}
  if (parentId) {
    const folder = await deps.request<TreeNode | null>('get', { id: parentId });
    if (folder?.kind !== 'folder') parentId = null;
  }
  await newNode(deps, 'topic', parentId ?? 'folder:unfiled', content);
}

export function saveName(deps: NodeActionsDeps, node: TreeNode, title: string): Promise<void> {
  return deps.enqueue(async () => {
    await deps.save();
    title = title.trim();
    const live = await deps.request<TreeNode | null>('get', { id: node.id });
    const previousTitle = live?.title ?? node.title;
    if (previousTitle === title) return;
    const refreshTitle = async (name: string) => {
      deps.tree.update({ ...node, title: name });
      const cached = deps.getDraft(node.id);
      if (cached) cached.note.title = name;
      const note = deps.currentNote();
      if (note) await deps.breadcrumbs(note);
      await deps.refreshRelations();
      if (deps.browser.visible) void deps.browser.refresh();
    };
    await deps.request('rename', { id: node.id, title });
    const updated = await deps.request<Material | null>('get', { id: node.id });
    const resolved = updated?.title || title.trim();
    deps.recordUndo({
      run: async applied => {
        await deps.save();
        await deps.request('rename', { id: node.id, title: previousTitle });
        applied();
        await refreshTitle(previousTitle);
      },
    });
    await refreshTitle(resolved);
  });
}

export function recordCreation(deps: NodeActionsDeps, node: TreeNode): void {
  deps.recordUndo({
    run: async applied => {
      await deps.save();
      const result = await deps.request<{ parentId: string | null; anchor: Anchor | null }>('undoCreation', {
        id: node.id,
      });
      applied();
      deps.forgetDraft(node.id);
      const wasOpen = deps.currentCardId() === node.id;
      if (wasOpen) deps.emptyWorkspace(t('从待办树中选择卡片。'));
      if (deps.activeFolderId() === node.id) deps.setActiveFolder(null);
      await deps.tree.refresh([result.parentId]);
      const parent = result.parentId ? await deps.request<Material | null>('get', { id: result.parentId }) : null;
      if (parent?.kind === 'folder') await deps.tree.reveal(parent.id);
      else if (parent && wasOpen) await deps.open(parent.id, result.anchor || undefined);
      if (deps.session.study) {
        deps.session.study = await deps.request<StudySnapshot>('reviewRefresh');
        await deps.session.present();
      }
      await deps.refreshRelations();
      await deps.refreshAnchors();
      await deps.refreshCounts();
      if (deps.browser.visible) void deps.browser.refresh();
    },
  });
}
