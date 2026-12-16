/** 估算仅属于当前设置视图，异步返回不得更新已离开的页面或解除层级优化的控件锁。 */

export interface EstimateView {
  preferenceHint(text: string): HTMLParagraphElement;
  busy(): boolean;
  current(): boolean;
}

export function bindEstimate(
  view: EstimateView,
  host: HTMLElement,
  button: HTMLButtonElement,
  status: HTMLElement,
  pending: string,
  calculate: () => Promise<HTMLElement[]>,
  failed: (message: string) => string,
): void {
  const available = () => host.isConnected !== false && view.current() && !view.busy();
  button.disabled = view.busy();
  button.onclick = async () => {
    if (button.disabled || !available()) return;
    button.disabled = true;
    status.replaceChildren(view.preferenceHint(pending));
    try {
      const lines = await calculate();
      if (available()) status.replaceChildren(...lines);
    } catch (error) {
      if (available())
        status.replaceChildren(view.preferenceHint(failed(error instanceof Error ? error.message : String(error))));
    } finally {
      if (available()) button.disabled = false;
    }
  };
}
