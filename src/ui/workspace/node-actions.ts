import type { CoreActionContracts } from '../../core/action-contracts';
import { t } from '../../core/i18n';
import { projectDocument, type AttachmentDocument } from '../../core/attachment-document';
import type { Anchor, Material, StudySnapshot, TreeNode } from '../../core/model';
import type { UndoEntry } from '../primitives';
import { adoptStudySnapshot, applyUndoneSession, withReadingSession } from './creation-session';

/** 新建/重命名卡片这一层要调的界面动作。 */
export type NodeActionsDeps = {
  services: {
    ask: (heading: string, initial: string, description?: string) => Promise<string | null>;
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    save: () => Promise<void>;
    open: (id: string, source?: Anchor, force?: boolean) => Promise<void>;
    breadcrumbs: (note: Material) => Promise<void>;
    emptyWorkspace: (text: string) => void;
    recordUndo: (entry: UndoEntry) => void;
  };
  views: {
    tree: {
      refresh(ids: Array<string | null>, extra?: string): Promise<void>;
      reveal(id: string): Promise<void>;
      update(node: TreeNode): void;
    };
    browser: { visible: boolean; close(): Promise<void>; refresh(): void; showCreated(id: string): Promise<void> };
    session: { study: StudySnapshot | null; present(): Promise<void>; applyPresentation(): void };
  };
  editor: {
    currentCardId: () => string | null;
    currentNote: () => Material | null;
    focusEditor: () => void;
    getDraft: (id: string) => { note: Material } | undefined;
    forgetDraft: (id: string) => void;
  };
  state: {
    activeFolderId: () => string | null;
    setActiveFolder: (id: string | null) => void;
  };
  refresh: {
    anchors: () => Promise<void>;
    relations: () => Promise<void>;
    counts: () => Promise<void>;
  };
};

async function safeParentId(
  deps: NodeActionsDeps,
  id: string | null | undefined,
  kind: 'folder' | 'topic' | 'material' | 'cloze',
): Promise<string | null> {
  if (!id) return kind === 'folder' ? null : 'folder:unfiled';
  const parent = await deps.services.request<Material | null>('get', { id }).catch(() => null);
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
  const title = kind === 'folder' ? await deps.services.ask(t('新建文件夹'), '') : '';
  if (kind === 'folder' && !title) return;
  if (kind !== 'folder' && deps.views.browser.visible && !stayInBrowser) await deps.views.browser.close();
  await deps.services.enqueue(async () => {
    await deps.services.save();

    const target = await safeParentId(deps, parentId, kind);

    const useAnchor = anchor && target === parentId;
    const body =
      typeof content === 'object'
        ? { content: projectDocument(content), documents: { content, answer: { text: '', objects: [] } } }
        : { content };
    const payload = {
      parentId: target,
      kind,
      ...body,
      ...(title ? { title } : {}),
      ...(useAnchor ? anchor : {}),
      wrapId,
    };
    const requestPayload = withReadingSession(deps.views.session.study, payload);
    const inHandSession = Boolean(requestPayload.readingSession);
    const { node, study } = await deps.services.request<{ node: Material; study?: StudySnapshot }>(
      'create',
      requestPayload,
    );
    if (wrapId) {
      deps.services.recordUndo({
        run: async applied => {
          await deps.services.save();
          await deps.services.request('restoreMove', { id: wrapId, parentId: target, expectedParentId: node.id });
          const undone = (await deps.services.request('undoCreation', { id: node.id })) as {
            parentId: string | null;
            study?: StudySnapshot;
          };
          applied();
          deps.editor.forgetDraft(node.id);
          await deps.views.tree.refresh([target, wrapId]);
          await applyUndoneSession(deps.views.session, undone.study, deps.editor.currentCardId(), () =>
            deps.services.request<StudySnapshot | undefined>('reviewRefresh', {
              mode: deps.views.session.study?.mode ?? 'reading',
            }),
          );
          if (deps.editor.currentCardId() !== wrapId) await deps.services.open(wrapId, undefined, true);
          await deps.refresh.counts();
        },
      });
    } else recordCreation(deps, node);
    await deps.views.tree.refresh([target], parentId && parentId !== 'folder:unfiled' ? parentId : undefined);
    if (inHandSession) {
      adoptStudySnapshot(deps.views.session, study);
    } else if (kind === 'folder') {
      deps.state.setActiveFolder(node.id);
      await deps.views.tree.reveal(node.id);
    } else if (stayInBrowser && deps.views.browser.visible) {
      await deps.views.browser.showCreated(node.id);
    } else {
      await deps.services.open(node.id);
      deps.editor.focusEditor();
    }
    await deps.refresh.counts();
    deps.views.session.applyPresentation();
  });
}

export async function openDiary(deps: NodeActionsDeps): Promise<void> {
  if (deps.views.browser.visible) await deps.views.browser.close();
  await deps.services.enqueue(async () => {
    await deps.services.save();
    const { node, created, folderCreated } =
      await deps.services.request<CoreActionContracts['openDiary']['output']>('openDiary');
    if (created) {
      recordCreation(deps, node);
      await deps.views.tree.refresh(folderCreated ? [null, node.parentId] : [node.parentId]);
      await deps.refresh.counts();
    }
    await deps.services.open(node.id);
    deps.views.session.applyPresentation();
    deps.editor.focusEditor();
  });
}

export async function createTopicInDefaultFolder(
  deps: NodeActionsDeps,
  content?: string | AttachmentDocument,
): Promise<void> {
  let parentId: string | null = null;
  try {
    const saved = await deps.services.request<{ folderId?: string } | null>('settingGet', {
      key: 'defaultTopicFolder',
    });
    parentId = saved?.folderId || null;
  } catch {}
  if (parentId) {
    const folder = await deps.services.request<TreeNode | null>('get', { id: parentId });
    if (folder?.kind !== 'folder') parentId = null;
  }
  await newNode(deps, 'topic', parentId ?? 'folder:unfiled', content);
}

export function saveName(deps: NodeActionsDeps, node: TreeNode, title: string): Promise<void> {
  return deps.services.enqueue(async () => {
    await deps.services.save();
    title = title.trim();
    const live = await deps.services.request<TreeNode | null>('get', { id: node.id });
    const previousTitle = live?.title ?? node.title;
    if (previousTitle === title) return;
    const refreshTitle = async (name: string) => {
      deps.views.tree.update({ ...node, title: name });
      const cached = deps.editor.getDraft(node.id);
      if (cached) cached.note.title = name;
      const note = deps.editor.currentNote();
      if (note) await deps.services.breadcrumbs(note);
      await deps.refresh.relations();
      if (deps.views.browser.visible) void deps.views.browser.refresh();
    };
    await deps.services.request('rename', { id: node.id, title });
    const updated = await deps.services.request<Material | null>('get', { id: node.id });
    const resolved = updated?.title || title.trim();
    deps.services.recordUndo({
      run: async applied => {
        await deps.services.save();
        await deps.services.request('rename', { id: node.id, title: previousTitle });
        applied();
        await refreshTitle(previousTitle);
      },
    });
    await refreshTitle(resolved);
  });
}

export function recordCreation(deps: NodeActionsDeps, node: TreeNode): void {
  deps.services.recordUndo({
    run: async applied => {
      await deps.services.save();
      const result = await deps.services.request<{
        parentId: string | null;
        anchor: Anchor | null;
        study?: StudySnapshot;
      }>('undoCreation', {
        id: node.id,
      });
      applied();
      deps.editor.forgetDraft(node.id);
      const wasOpen = deps.editor.currentCardId() === node.id;
      if (wasOpen) deps.services.emptyWorkspace(t('从待办树中选择卡片。'));
      if (deps.state.activeFolderId() === node.id) deps.state.setActiveFolder(null);
      await deps.views.tree.refresh([result.parentId]);
      const parent = result.parentId
        ? await deps.services.request<Material | null>('get', { id: result.parentId })
        : null;
      if (parent?.kind === 'folder') await deps.views.tree.reveal(parent.id);
      else if (parent && wasOpen) await deps.services.open(parent.id, result.anchor || undefined);
      if (deps.views.session.study) {
        await applyUndoneSession(deps.views.session, result.study, deps.editor.currentCardId(), () =>
          deps.services.request<StudySnapshot | undefined>('reviewRefresh', {
            mode: deps.views.session.study?.mode ?? 'reading',
          }),
        );
      }
      await deps.refresh.relations();
      await deps.refresh.anchors();
      await deps.refresh.counts();
      if (deps.views.browser.visible) void deps.views.browser.refresh();
    },
  });
}
