// 树的顶部自绘横向滚动条（收起原生横向条，同步 scrollLeft 与滑块拖拽）。
// 只做一件事：把 scroller 的 scrollLeft 映射到一条细条上，并支持拖滑块 / 点轨道。
// 除了滚动，内容宽度变化（换卡、展开、搜索）也要重算滑块，所以同时看 ResizeObserver 与内容改动。
export type HScrollHandle = { sync: () => void };

export function mountHScroll(scroller: HTMLElement, bar: HTMLElement): HScrollHandle {
  const thumb = bar.firstElementChild as HTMLElement;
  const maxScroll = () => Math.max(0, scroller.scrollWidth - scroller.clientWidth);
  const trackWidth = () => Math.max(0, bar.clientWidth - 4);

  const sync = () => {
    const max = maxScroll();
    if (max <= 1) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const track = trackWidth();
    if (track <= 0) return;
    const size = Math.min(
      track,
      Math.max(48, Math.round(track * 0.12), Math.round((track * scroller.clientWidth) / scroller.scrollWidth)),
    );
    const travel = Math.max(1, track - size);
    const left = Math.round((scroller.scrollLeft / max) * travel);
    thumb.style.width = size + 'px';
    thumb.style.transform = `translateX(${left}px)`;
  };

  let frame = 0;
  const schedule = () => {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        sync();
      });
  };
  scroller.addEventListener('scroll', sync, { passive: true });
  new ResizeObserver(schedule).observe(scroller);
  new MutationObserver(schedule).observe(scroller, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['style'],
  });
  window.addEventListener('resize', schedule);

  let dragging = false;
  let startX = 0;
  let startLeft = 0;
  thumb.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    thumb.setPointerCapture(event.pointerId);
    dragging = true;
    startX = event.clientX;
    startLeft = scroller.scrollLeft;
  });
  thumb.addEventListener('pointermove', event => {
    if (!dragging) return;
    const max = maxScroll();
    const travel = Math.max(1, trackWidth() - thumb.offsetWidth);
    scroller.scrollLeft = startLeft + ((event.clientX - startX) / travel) * max;
  });
  const stop = () => {
    dragging = false;
  };
  thumb.addEventListener('pointerup', stop);
  thumb.addEventListener('pointercancel', stop);

  bar.addEventListener('pointerdown', event => {
    if (event.target === thumb) return;
    const max = maxScroll();
    if (max <= 0) return;
    const bounds = bar.getBoundingClientRect();
    const travel = Math.max(1, trackWidth() - thumb.offsetWidth);
    const ratio = (event.clientX - bounds.left - 2 - thumb.offsetWidth / 2) / travel;
    scroller.scrollLeft = Math.max(0, Math.min(1, ratio)) * max;
  });

  sync();
  return { sync };
}
