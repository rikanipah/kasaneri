/**
 * 设置页的通用渲染件：提示段落与分组卡片。
 * 它们只生成 DOM，不读写设置状态，因此设置页各分区都可以直接复用。
 */
export function preferenceHint(text: string): HTMLParagraphElement {
  const paragraph = document.createElement('p');
  paragraph.className = 'preference-hint';
  paragraph.textContent = text;
  return paragraph;
}

export function createHint(host: () => HTMLElement): (text: string) => void {
  return (text: string) => {
    host().append(preferenceHint(text));
  };
}

export function createSection(
  host: () => HTMLElement,
  onCard?: (card: HTMLElement) => void,
): (name: string) => HTMLElement {
  return (name: string) => {
    const card = document.createElement('section');
    card.className = 'preference-card';
    const heading = document.createElement('h4');
    heading.className = 'preference-group-title';
    heading.textContent = name;
    card.append(heading);
    host().append(card);
    onCard?.(card);
    return card;
  };
}
