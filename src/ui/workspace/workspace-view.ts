import type { Anchor, Material, TreeNode } from '../../core/model';
import { parseInlineTitleMath, renderTitleWithMath } from '../trees';

/** 当前卡片在工作区里的「外壳」：面包屑、锚点高亮、跳回来源位置。 */
export type WorkspaceViewDeps = {
  services: {
    request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    enqueue: (action: () => Promise<void>) => Promise<void>;
    open: (id: string) => Promise<void>;
  };
  tree: {
    reveal(id: string): Promise<void>;
    setActiveFolder: (id: string | null) => void;
    pathFor?: (id: string) => Promise<TreeNode[]>;
  };
  editor: {
    currentDraft: () => { note: Material } | null;
    editors: () => {
      question: { setAnchors(anchors: Anchor[]): void; selectSource(source: Anchor): boolean };
      answer?: { setAnchors(anchors: Anchor[]): void; selectSource(source: Anchor): boolean };
    } | null;
    cacheAnchors: (id: string, anchors: Anchor[]) => void;
  };
  plain: () => boolean;
};

let breadcrumbObserver: ResizeObserver | undefined;

export function clearBreadcrumbs(): void {
  breadcrumbObserver?.disconnect();
  breadcrumbObserver = undefined;
  document.getElementById('breadcrumbs')?.replaceChildren();
}

export async function renderBreadcrumbs(deps: WorkspaceViewDeps, note: Material): Promise<void> {
  const rawPath = await (deps.tree.pathFor
    ? deps.tree.pathFor(note.id)
    : deps.services.request<TreeNode[]>('path', { id: note.id }));
  const path = rawPath.length ? rawPath : [note];
  if (deps.editor.currentDraft()?.note.id !== note.id) return;
  const nav = document.getElementById('breadcrumbs')!;
  breadcrumbObserver?.disconnect();
  const parts = path.map(node => {
    const hasMath = parseInlineTitleMath(node.title) !== null;
    const name = Array.from(node.title);
    const title = !hasMath && name.length > 30 ? name.slice(0, 29).join('') + '…' : node.title;
    const element = document.createElement(node.id === note.id || deps.plain() ? 'span' : 'button');
    renderTitleWithMath(element, title);
    element.title = node.title;
    if (node.id === note.id) element.className = 'current';
    else if (!deps.plain()) {
      if (node.kind === 'folder') {
        element.className = 'breadcrumb-folder';
        element.onclick = () =>
          void deps.services.enqueue(async () => {
            deps.tree.setActiveFolder(node.id);
            await deps.tree.reveal(node.id);
          });
      } else element.onclick = () => void deps.services.enqueue(() => deps.services.open(node.id));
    }
    return element;
  });
  const display = (collapsed: boolean) => {
    const shown = collapsed
      ? [
          ...parts.slice(0, 2),
          Object.assign(document.createElement('span'), { textContent: '…', className: 'breadcrumb-ellipsis' }),
          ...parts.slice(-2),
        ]
      : parts;
    nav.replaceChildren();
    for (const part of shown) {
      const slash = document.createElement('span');
      slash.className = 'slash';
      slash.textContent = '/';
      nav.append(slash, part);
    }
  };
  const layout = () => {
    if (deps.editor.currentDraft()?.note.id !== note.id) return;
    nav.classList.add('is-measuring');
    display(false);
    const narrow = nav.scrollWidth > nav.clientWidth + 1;
    nav.classList.remove('is-measuring');
    if (path.length > 4 && narrow) display(true);
  };
  layout();
  breadcrumbObserver = new ResizeObserver(layout);
  breadcrumbObserver.observe(nav);
}

export function selectSource(editors: WorkspaceViewDeps['editor']['editors'], source: Anchor): void {
  const current = editors();
  if (source.section === 'answer' && current?.answer) current.answer.selectSource(source);
  else if (!current?.question.selectSource(source)) current?.answer?.selectSource(source);
}

export async function refreshAnchors(deps: WorkspaceViewDeps): Promise<void> {
  const draft = deps.editor.currentDraft();
  if (!draft) return;
  const id = draft.note.id;
  const list = await deps.services.request<Array<{ id: string; anchor: Anchor }>>('anchors', { id });
  const editors = deps.editor.editors();
  if (deps.editor.currentDraft()?.note.id !== id || !editors) return;
  const anchors = list.map(entry => entry.anchor);
  deps.editor.cacheAnchors(id, anchors);
  editors.question.setAnchors(anchors);
  editors.answer?.setAnchors(anchors);
}
