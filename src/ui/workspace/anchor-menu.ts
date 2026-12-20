/** 锚点点击后的单/多选上下文菜单渲染与关联转换、删除动作。 */
import { t } from '../../core/i18n';
import type { Anchor, Material, RelationRequest } from '../../core/model';
import { cardChoiceKind, cardChoiceLabel, cardChoiceRow, type Draft, type MenuTone } from '../primitives';
import type { AnchorActionsDeps } from './anchor-actions-deps';

export interface AnchorMenuCtx {
  readonly menuElement: () => HTMLElement;
  readonly cancelReselection: () => void;
  readonly showMenu: (menu: HTMLElement, event: MouseEvent) => void;
  readonly menuItem: (
    label: string,
    action: () => void,
    container?: HTMLElement,
    danger?: boolean,
    toneLabel?: string,
  ) => void;
  readonly menuStep: (label: string, run: () => void, tone?: MenuTone) => void;
  readonly reselectAnchor: (
    draft: Draft,
    section: 'question' | 'answer',
    id: string,
    directed: boolean,
    prerequisite: boolean,
  ) => void;
  readonly syncAnchorToChild: (draft: Draft, id: string) => Promise<void>;
  readonly current: () => Draft | null;
  readonly editorFor: (section: 'question' | 'answer') => unknown;
  readonly isDirected: (id: string) => boolean;
  readonly enqueue: (task: () => Promise<void>) => Promise<void>;
  readonly save: () => Promise<void>;
  readonly request: AnchorActionsDeps['services']['request'];
  readonly emit: (event: { type: 'relations:changed'; refreshAnchors: boolean }) => Promise<void>;
  readonly systemZone?: () => boolean;
  readonly memoryFocus: () => string | null;
  readonly placeDirectCard: (id: string, focusId: string, role: 'parent' | 'sibling' | 'child') => Promise<boolean>;
  readonly refreshMemory: () => Promise<void>;
  readonly focusInMemoryTree: (id: string) => void;
  readonly recordUndo: (entry: { run: (applied: () => void) => Promise<void> }) => void;
  readonly refreshAnchors: () => Promise<void>;
}

export function renderAnchorContextMenu(
  ctx: AnchorMenuCtx,
  event: MouseEvent,
  ids: Array<{ id: string; prerequisite: boolean }>,
  section: 'question' | 'answer',
): void {
  ctx.cancelReselection();
  const draft = ctx.current();
  const editor = ctx.editorFor(section);
  if (!draft || !editor) return;
  const menu = ctx.menuElement();

  const actions = ({ id, prerequisite }: { id: string; prerequisite: boolean }) => {
    menu.replaceChildren();
    const directed = prerequisite || ctx.isDirected(id);
    ctx.menuItem(t('重新选择高亮区域'), () => ctx.reselectAnchor(draft, section, id, directed, prerequisite));
    if (!prerequisite)
      ctx.menuStep('转为关联卡片', () => {
        menu.replaceChildren();
        for (const [label, relation] of [
          ['转为关联父卡', 'parent'],
          ['转为关联同级卡', 'sibling'],
          ['转为关联子卡', 'child'],
        ] as const) {
          ctx.menuItem(
            t(label),
            () =>
              void ctx.enqueue(async () => {
                if (ctx.current() !== draft) return;
                await ctx.save();
                const changed = await ctx.request<boolean>('convertHighlight', {
                  sourceId: draft.note.id,
                  targetId: id,
                  section,
                  revision: draft.note.revision,
                  relation,
                  directed,
                });
                if (!changed) return;
                await ctx.emit({ type: 'relations:changed', refreshAnchors: true });
              }),
            menu,
            false,
            label,
          );
        }
        ctx.showMenu(menu, event);
      });
    const systemOnly = Boolean(ctx.systemZone?.());
    if (!directed && !systemOnly)
      ctx.menuItem(t('同步至子卡片'), () => void ctx.enqueue(() => ctx.syncAnchorToChild(draft, id)));
    for (const [label, kind, tone] of [
      ['加入记忆树关联', 'related', 'related'],
      ['加入记忆树先修', 'prerequisite', 'prerequisite'],
      ['加入记忆树直属', 'memory', 'neutral'],
    ] as const) {
      if (systemOnly && kind !== 'related') continue;
      ctx.menuStep(
        label,
        () => {
          menu.replaceChildren();
          for (const [direction, role] of [
            ['父级', 'parent'],
            ['同级', 'sibling'],
            ['子级', 'child'],
          ] as const) {
            if (kind === 'prerequisite' && role === 'sibling') continue;
            ctx.menuItem(
              t(direction),
              () =>
                void ctx.enqueue(async () => {
                  if (ctx.current() !== draft) return;
                  const focusId = ctx.memoryFocus();
                  if (!focusId || focusId === id) throw Error(t('请选择另一张卡片。'));
                  await ctx.save();
                  if (kind === 'memory') {
                    await ctx.placeDirectCard(id, focusId, role);
                    return;
                  }
                  const relationRequest: RelationRequest = ctx.request;
                  const changed = await relationRequest('addHighlightMemoryRelation', {
                    sourceId: draft.note.id,
                    focusId,
                    targetId: id,
                    section,
                    kind,
                    role,
                  });
                  if (changed) await ctx.refreshMemory();
                }),
            );
          }
          ctx.showMenu(menu, event);
        },
        tone,
      );
    }

    ctx.menuItem(t('在记忆树聚焦'), () => ctx.focusInMemoryTree(id));

    ctx.menuItem(
      t('删除高亮'),
      () =>
        void ctx.enqueue(async () => {
          await ctx.save();
          const existing = (
            await ctx.request<Array<{ id: string; anchor: Anchor }>>('anchors', { id: draft.note.id })
          ).find(
            item =>
              item.id === id &&
              (item.anchor.section ?? 'question') === section &&
              (prerequisite
                ? item.anchor.highlight === 'prerequisite'
                : directed
                  ? item.anchor.highlight === 'related'
                  : item.anchor.highlight !== 'prerequisite' && item.anchor.highlight !== 'related'),
          )?.anchor;
          await ctx.request(
            'removeHighlight',
            directed ? { id, sourceId: draft.note.id, ...(prerequisite ? { prerequisite: true } : {}) } : { id },
          );
          if (existing) {
            const start = existing.start ?? 0;
            ctx.recordUndo({
              run: async applied => {
                await ctx.save();
                const range = {
                  from: start,
                  to: start + existing.quote.length,
                  section: existing.section ?? 'question',
                };
                if (directed)
                  await ctx.request('setDirectedHighlight', {
                    ...range,
                    sourceId: draft.note.id,
                    targetId: id,
                    revision: draft.note.revision,
                    ...(prerequisite ? { prerequisite: true } : {}),
                  });
                else
                  await ctx.request('setAnchor', {
                    ...range,
                    id,
                    sourceId: draft.note.id,
                    sourceRevision: draft.note.revision,
                  });
                applied();
                await ctx.refreshAnchors();
              },
            });
          }
          await ctx.refreshAnchors();
        }),
      menu,
      true,
    );
    ctx.showMenu(menu, event);
  };

  if (ids.length === 1) {
    actions(ids[0]);
    return;
  }
  menu.replaceChildren();
  for (const [index, hit] of ids.entries()) {
    const { id, prerequisite } = hit;
    if (index) menu.append(document.createElement('hr'));
    const row = cardChoiceRow(prerequisite ? 'prerequisite' : ctx.isDirected(id) ? 'related' : 'topic', '…');
    row.button.onclick = () => actions(hit);
    menu.append(row.button);
    void ctx
      .request<Material | null>('get', { id })
      .then(child => {
        if (!child || !row.button.isConnected) return;
        row.setKind(prerequisite ? 'prerequisite' : cardChoiceKind(child, ctx.isDirected(id)));
        row.setLabel(cardChoiceLabel(child));
        ctx.showMenu(menu, event);
      })
      .catch(() => {});
  }
  ctx.showMenu(menu, event);
}
