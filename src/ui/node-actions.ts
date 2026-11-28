import { t } from '../core/i18n';
import type { Anchor, Material, StudySnapshot, TreeNode } from '../core/model';
import type { UndoEntry } from './undo-stack';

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
  browser: { visible: boolean; close(): Promise<void>; refresh(): void };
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

export const untitledCard = () => ({
  topic: t('未命名主题'),
  material: t('未命名提取'),
  cloze: t('未命名检测卡'),
});

async function safeParentId(deps: NodeActionsDeps, id: string | null | undefined, kind: 'folder' | 'topic' | 'material' | 'cloze'): Promise<string | null> {
  if (!id) return kind === 'folder' ? null : 'folder:unfiled';
  const parent = await deps.request<Material | null>('get', { id }).catch(() => null);
  if (parent && (kind !== 'folder' || parent.kind === 'folder')) return parent.id;
  return kind === 'folder' ? null : 'folder:unfiled';
}

export async function newNode(
  deps: NodeActionsDeps,
  kind: 'folder' | 'topic' | 'material' | 'cloze',
  parentId: string | null,
  content?: string,
  anchor?: { from: number; to: number; section: 'question' | 'answer'; revision: number },
  { jump }: { jump?: boolean } = {},
): Promise<void> {
  const title = kind === 'folder' ? await deps.ask(t('新建文件夹'), '') : '';
  if (kind === 'folder' && !title) return;
  if (kind !== 'folder' && deps.browser.visible) await deps.browser.close();
  await deps.enqueue(async () => {
    await deps.save();
    const target = await safeParentId(deps, parentId, kind);
    const useAnchor = anchor && target === parentId;
    const { node } = await deps.request<{ node: Material }>('create', { parentId: target, kind, content, ...(title ? { title } : {}), ...(useAnchor ? anchor : {}) });
    recordCreation(deps, node);
    await deps.tree.refresh([target], parentId && parentId !== 'folder:unfiled' ? parentId : undefined);
    const shouldJump = kind === 'folder' ? false : kind === 'topic' ? !!jump : true;
    if (kind === 'folder') {
      deps.setActiveFolder(node.id);
      await deps.tree.reveal(node.id);
    } else if (shouldJump) await deps.open(node.id);
    else if (anchor) await deps.refreshAnchors();
    await deps.refreshCounts();
    deps.session.applyPresentation();
  });
}

export async function createTopicInDefaultFolder(deps: NodeActionsDeps, content?: string): Promise<void> {
  let parentId: string | null = null;
  try {
    const saved = await deps.request<{ folderId?: string } | null>('settingGet', { key: 'defaultTopicFolder' });
    parentId = saved?.folderId || null;
  } catch {  }
  if (parentId) {
    const folder = await deps.request<TreeNode | null>('get', { id: parentId });
    if (folder?.kind !== 'folder') parentId = null;
  }
  await newNode(deps, 'topic', parentId ?? 'folder:unfiled', content, undefined, { jump: !content?.trim() });
}

export async function createMemoryChild(
  deps: NodeActionsDeps,
  id: string,
  kind: 'topic' | 'material' | 'cloze',
  title = kind === 'cloze' ? t('未命名检测子卡片') : untitledCard()[kind],
): Promise<void> {
  if (deps.browser.visible) await deps.browser.close();
  await deps.enqueue(async () => {
    await deps.save();
    const { node } = await deps.request<{ node: Material }>('createMemoryChild', { id, kind, title });
    recordCreation(deps, node);
    await deps.tree.refresh([node.parentId]);
    await deps.open(node.id);
    deps.focusEditor();
    await deps.refreshCounts();
  });
}

export function saveName(deps: NodeActionsDeps, node: TreeNode, title: string): Promise<void> {
  return deps.enqueue(async () => {
    await deps.save();
    await deps.request('rename', { id: node.id, title });
    node.title = title;
    deps.tree.update(node);
    const cached = deps.getDraft(node.id);
    if (cached) cached.note.title = title;
    const note = deps.currentNote();
    if (note) await deps.breadcrumbs(note);
    await deps.refreshRelations();
    if (deps.browser.visible) void deps.browser.refresh();
  });
}

export function recordCreation(deps: NodeActionsDeps, node: TreeNode): void {
  deps.recordUndo({
    run: async applied => {
      await deps.save();
      const result = await deps.request<{ parentId: string | null; anchor: Anchor | null }>('undoCreation', { id: node.id });
      applied();
      deps.forgetDraft(node.id);
      const wasOpen = deps.currentCardId() === node.id;
      if (wasOpen) deps.emptyWorkspace(t('从目录树中选择卡片。'));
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
