import { t } from '../core/i18n';
import type { Anchor, Material, TreeNode } from '../core/model';

export type WorkspaceViewDeps = {
  request: <T = any>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  open: (id: string) => Promise<void>;
  tree: { reveal(id: string): Promise<void> };
  setActiveFolder: (id: string | null) => void;
  currentDraft: () => { note: Material } | null;
  editors: () => {
    question: { setAnchors(anchors: Anchor[]): void; selectSource(source: Anchor): boolean };
    answer?: { setAnchors(anchors: Anchor[]): void; selectSource(source: Anchor): boolean };
  } | null;
  cacheAnchors: (id: string, anchors: Anchor[]) => void;
  plain: () => boolean;
};

export async function renderBreadcrumbs(deps: WorkspaceViewDeps, note: Material): Promise<void> {
  const path = await deps.request<TreeNode[]>('path', { id: note.id });
  const nav = document.getElementById('breadcrumbs')!;
  nav.replaceChildren();
  for (const node of path) {
    const slash = document.createElement('span');
    slash.className = 'slash';
    slash.textContent = '/';
    nav.append(slash);
    if (node.id === note.id) {
      const name = document.createElement('span');
      name.className = 'current';
      name.textContent = node.title;
      nav.append(name);
    } else if (deps.plain()) {
      const text = document.createElement('span');
      text.textContent = node.title;
      nav.append(text);
    } else if (node.kind === 'folder') {
      const button = document.createElement('button');
      button.className = 'breadcrumb-folder';
      button.textContent = node.title;
      button.title = t('打开这个文件夹');
      button.onclick = () => void deps.enqueue(async () => {
        deps.setActiveFolder(node.id);
        await deps.tree.reveal(node.id);
      });
      nav.append(button);
    } else {
      const button = document.createElement('button');
      button.textContent = node.title;
      button.onclick = () => void deps.enqueue(() => deps.open(node.id));
      nav.append(button);
    }
  }
}

export function selectSource(editors: WorkspaceViewDeps['editors'], source: Anchor): void {
  const current = editors();
  if (source.section === 'answer' && current?.answer) current.answer.selectSource(source);
  else if (!current?.question.selectSource(source)) current?.answer?.selectSource(source);
}

export async function refreshAnchors(deps: WorkspaceViewDeps): Promise<void> {
  const draft = deps.currentDraft();
  if (!draft) return;
  const id = draft.note.id;
  const list = await deps.request<Array<{ id: string; anchor: Anchor }>>('anchors', { id });
  const editors = deps.editors();
  if (deps.currentDraft()?.note.id !== id || !editors) return;
  const anchors = list.map(entry => entry.anchor);
  deps.cacheAnchors(id, anchors);
  editors.question.setAnchors(anchors);
  editors.answer?.setAnchors(anchors);
}
