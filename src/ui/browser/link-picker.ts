/** 文本锚点多目标跳转浮层选择器。 */
import type { TreeNode } from '../../core/model';
import { cardChoiceKind, cardChoiceLabel, cardChoiceRow, type CardChoiceKind } from '../primitives';

export type LinkPickerDeps = {
  request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (task: () => Promise<void>) => Promise<void>;
  open: (id: string) => Promise<void>;
};

export function createLinkPicker(deps: LinkPickerDeps) {
  return async function showLinkPicker(
    ids: string[],
    at: { x: number; y: number },
    types: Record<string, string> = {},
  ): Promise<void> {
    document.getElementById('link-picker')?.remove();
    const box = document.createElement('div');
    box.id = 'link-picker';
    box.setAttribute('role', 'menu');
    for (const [index, id] of ids.entries()) {
      let label = id;
      let kind = (types[id] ?? 'topic') as CardChoiceKind;
      try {
        const node = await deps.request<TreeNode>('get', { id });
        if (node) {
          label = cardChoiceLabel(node);
          if (!types[id]) kind = cardChoiceKind(node);
        }
      } catch {}
      if (index) box.append(document.createElement('hr'));
      const row = cardChoiceRow(kind, label);
      row.button.onclick = () => {
        box.remove();
        void deps.enqueue(() => deps.open(id));
      };
      box.append(row.button);
    }
    box.style.left = Math.max(8, Math.min(window.innerWidth - 306, at.x + 6)) + 'px';
    box.style.top = Math.max(8, Math.min(window.innerHeight - 160, at.y + 6)) + 'px';
    document.body.append(box);
    const dismiss = (event: PointerEvent) => {
      if (!box.contains(event.target as Node)) {
        box.remove();
        document.removeEventListener('pointerdown', dismiss);
      }
    };
    setTimeout(() => document.addEventListener('pointerdown', dismiss), 0);
    document.addEventListener(
      'keydown',
      function escape(event) {
        if (event.key === 'Escape') {
          box.remove();
          document.removeEventListener('keydown', escape);
        }
      },
      { once: true },
    );
  };
}
