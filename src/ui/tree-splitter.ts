/** 待办树与记忆树上下分栏拖拽及比例持久化。 */

export function clampTreeSplit(value: number): number {
  return Math.round(Math.max(15, Math.min(85, value)));
}

export function mountTreeSplitter(
  divider: HTMLElement,
  directoryPanel: HTMLElement,
  storageKey = 'ir.treeSplit',
): void {
  let treeSplit = 62;
  const resizeTrees = (value: number) => {
    treeSplit = clampTreeSplit(value);
    directoryPanel.style.setProperty('--directory-ratio', String(treeSplit / 100));
    divider.setAttribute('aria-valuenow', String(treeSplit));
  };
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved !== null && Number.isFinite(Number(saved))) treeSplit = Number(saved);
  } catch {}
  resizeTrees(treeSplit);
  const saveTreeSplit = () => {
    try {
      localStorage.setItem(storageKey, String(treeSplit));
    } catch {}
  };
  divider.onpointerdown = event => {
    if (event.button !== 0) return;
    divider.setPointerCapture(event.pointerId);
  };
  divider.onpointermove = event => {
    if (!divider.hasPointerCapture(event.pointerId)) return;
    const bounds = directoryPanel.getBoundingClientRect();
    const available = bounds.height - divider.offsetHeight;
    if (available > 0) resizeTrees(((event.clientY - bounds.top - divider.offsetHeight / 2) / available) * 100);
  };
  divider.onlostpointercapture = saveTreeSplit;
  divider.onkeydown = event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    resizeTrees(treeSplit + (event.key === 'ArrowUp' ? -3 : 3));
    saveTreeSplit();
  };
}
