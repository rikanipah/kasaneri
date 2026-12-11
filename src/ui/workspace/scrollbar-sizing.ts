/** 按滚动视口比例设置滑块最短长度，覆盖动态新增及隐藏后展开的滚动区。 */
export function installScrollbarSizing(): void {
  const observed = new Set<HTMLElement>(),
    pending = new Set<HTMLElement>(),
    scan = new Set<HTMLElement>([document.body]);
  let frame = 0;
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(flush);
  };
  const resize = new ResizeObserver(entries => {
    for (const entry of entries) pending.add(entry.target as HTMLElement);
    schedule();
  });
  const inspect = (node: HTMLElement) => {
    const style = getComputedStyle(node),
      scrollable = /auto|scroll|overlay/.test(style.overflowX + ' ' + style.overflowY);
    if (scrollable && !observed.has(node)) {
      observed.add(node);
      resize.observe(node);
      pending.add(node);
    } else if (!scrollable && observed.delete(node)) resize.unobserve(node);
  };
  function flush() {
    frame = 0;
    for (const root of scan) {
      if (!root.isConnected) continue;
      inspect(root);
      for (const node of root.querySelectorAll<HTMLElement>('*')) inspect(node);
    }
    scan.clear();
    for (const node of observed)
      if (!node.isConnected) {
        resize.unobserve(node);
        observed.delete(node);
        pending.delete(node);
      }
    for (const node of pending) {
      if (!node.isConnected) continue;
      const height = Math.max(48, Math.round(node.clientHeight * 0.12)) + 'px';
      const width = Math.max(48, Math.round(node.clientWidth * 0.12)) + 'px';
      if (node.style.getPropertyValue('--scrollbar-min-height') !== height)
        node.style.setProperty('--scrollbar-min-height', height);
      if (node.style.getPropertyValue('--scrollbar-min-width') !== width)
        node.style.setProperty('--scrollbar-min-width', width);
    }
    pending.clear();
  }
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes' && record.target instanceof HTMLElement) scan.add(record.target);
      for (const node of record.addedNodes) if (node instanceof HTMLElement) scan.add(node);
    }
    schedule();
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  schedule();
}
