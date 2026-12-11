import type { TreeNode } from '../../core/model';

/** 快速切换器要调的界面动作。 */
export type SwitcherDeps = {
  request: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  enqueue: (action: () => Promise<void>) => Promise<void>;
  open: (id: string) => Promise<void>;
  error: (text: string) => void;
};

export function mountSwitcher(deps: SwitcherDeps): { show: () => void } {
  const dialog = document.getElementById('switcher') as HTMLDialogElement;
  const input = document.getElementById('search-input') as HTMLInputElement;
  const results = document.getElementById('search-results') as HTMLElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  input.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const query = input.value;
      try {
        const entries = await deps.request<TreeNode[]>('search', { query });
        if (input.value !== query) return;
        results.replaceChildren();
        for (const node of entries) {
          const button = document.createElement('button');
          button.textContent = node.title;
          button.onclick = () => {
            dialog.close();
            void deps.enqueue(() => deps.open(node.id));
          };
          results.append(button);
        }
      } catch (error) {
        deps.error(String(error));
      }
    }, 150);
  };
  return {
    show: () => {
      if (!dialog.open) dialog.showModal();
      input.focus();
    },
  };
}
