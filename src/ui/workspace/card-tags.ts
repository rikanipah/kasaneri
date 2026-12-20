import { t } from '../../core/i18n';
import { splitTags, tagLabel } from '../../core/tags';
import type { CardFlags } from './session';

/** 卡片标签面板要调的界面动作。 */
export type CardTagsDeps = {
  request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  currentCardId: () => string | null;
  flags: (id: string) => CardFlags | undefined;
  refreshHold: () => Promise<void>;
  recordUndo?: (entry: { run: (applied: () => void) => Promise<void> }) => void;
};

export interface CardTagsPanel {
  render(): Promise<void>;

  toggle(show?: boolean): void;

  refreshIfOpen(): void;
}

export function mountCardTags(deps: CardTagsDeps): CardTagsPanel {
  const panel = document.getElementById('card-tags-panel') as HTMLElement;
  const list = document.getElementById('card-tags-list') as HTMLElement;
  const input = document.getElementById('card-tags-input') as HTMLInputElement;
  const render = async (): Promise<void> => {
    const id = deps.currentCardId();
    if (!id) {
      list.replaceChildren();
      return;
    }
    const tags = await deps.request<string[]>('cardTags', { id });

    const laterCount = tags.includes('later') ? await deps.request<number>('laterCount', { id }) : 0;
    const leechCount = tags.includes('leech') ? await deps.request<number>('leechCount', { id }) : 0;
    if (deps.currentCardId() !== id) return;
    list.replaceChildren();
    for (const tag of tags) {
      const chip = document.createElement('span');
      chip.className = 'card-tag';

      const flags = deps.flags(id);
      const buriedLabel =
        flags?.buriedReview && flags?.buriedTodo
          ? t('已搁置（记忆 / 待办）')
          : flags?.buriedReview
            ? t('记忆搁置')
            : flags?.buriedTodo
              ? t('待办搁置')
              : null;
      chip.textContent =
        tag === 'later' && laterCount
          ? 'later(' + laterCount + ')'
          : tag === 'leech' && leechCount
            ? tag + '(' + leechCount + ')'
            : tag === 'buried' && buriedLabel
              ? buriedLabel
              : tagLabel(tag);
      chip.title = tag;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = t('移除属性');
      remove.onclick = () =>
        void deps.enqueue(async () => {
          await deps.request('removeCardTag', { id, tag });
          deps.recordUndo?.({
            run: async applied => {
              await deps.request('addCardTag', { id, tag });
              applied();
              if (tag === 'hold') await deps.refreshHold();
              await render();
            },
          });
          if (tag === 'hold') await deps.refreshHold();
          await render();
        });
      chip.append(remove);
      list.append(chip);
    }
  };
  const toggle = (show?: boolean): void => {
    const open = (show ?? panel.hidden) && !!deps.currentCardId();
    panel.hidden = !open;
    if (open) {
      if (show !== true || document.activeElement !== input) input.value = '';
      input.focus();
      void render();
    }
  };
  document.getElementById('card-tags')!.onclick = event => {
    event.stopPropagation();
    toggle();
  };
  input.onkeydown = event => {
    if (event.isComposing || event.key !== 'Enter') return;
    event.preventDefault();

    const tags = splitTags(input.value),
      id = deps.currentCardId();
    if (!tags.length || !id) return;
    input.value = '';
    void deps.enqueue(async () => {
      const before = new Set(await deps.request<string[]>('cardTags', { id }));
      const added = tags.filter(tag => !before.has(tag));
      for (const tag of added) await deps.request('addCardTag', { id, tag });
      if (added.length)
        deps.recordUndo?.({
          run: async applied => {
            for (const tag of added) await deps.request('removeCardTag', { id, tag });
            applied();
            await render();
          },
        });
      await render();
      input.focus();
    });
  };
  document.addEventListener('pointerdown', event => {
    if (!(event.target as HTMLElement).closest('#card-tags,#card-tags-panel')) panel.hidden = true;
  });
  return {
    render,
    toggle,
    refreshIfOpen: () => {
      if (!deps.currentCardId()) panel.hidden = true;
      else if (!panel.hidden) void render();
    },
  };
}
