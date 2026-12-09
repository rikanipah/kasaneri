import { t } from '../core/i18n';

/**
 * 设置页的通用渲染件：提示段落、可折叠小节、Markdown 速查表。
 * 它们只生成 DOM，不读写设置状态，因此设置页各分区都可以直接复用。
 */
export function preferenceHint(text: string): HTMLParagraphElement {
  const paragraph = document.createElement('p');
  paragraph.className = 'preference-hint';
  paragraph.textContent = text;
  return paragraph;
}

export function outlineSection(
  title: string,
  style: 'preference-folder' | 'preference-sub',
  open = false,
): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = style;
  details.open = open;
  const summary = document.createElement('summary');
  summary.textContent = title;
  details.append(summary);
  return details;
}

export function markdownReference(): HTMLElement {
  const guide = outlineSection(t('Markdown 语法速查'), 'preference-folder');
  guide.classList.add('markdown-help');
  const samples = [
    {
      name: t('标题与行内格式'),
      lines: ['# ' + t('标题'), '## ' + t('标题'), '', '**' + t('加粗') + '**', '*' + t('斜体') + '*', '`print()`'],
    },
    { name: t('引用与列表'), lines: ['> ' + t('引用'), '', '- A', '- B', '', '1. A', '2. B'] },
    {
      name: t('代码块'),
      lines: ['```python', 'print("Hello")', '```'],
      note: t('语言名可省略。光标离开后可用代码块右上角的按钮复制代码。'),
    },
    { name: t('表格'), lines: ['| A | B |', '| --- | --- |', '| 1 | 2 |'] },
    {
      name: t('网页和本地文件链接'),
      lines: ['[' + t('链接') + '](https://example.com)', '[report.pdf](file:///C:/Docs/report.pdf)'],
      note: t('在正文或答案右键选择「插入外部文件链接…」可选取文件。点击带箭头的链接可打开目标。'),
    },
    { name: t('行内公式'), lines: ['$E=mc^2$', '\\(E=mc^2\\)'] },
    { name: t('独立公式'), lines: ['$$', '\\frac{1}{2} + \\frac{1}{2} = 1', '$$'] },
    { name: t('检测卡挖空'), lines: ['A + [...] = C'], note: t('在检测内容中填 [...]，把被挖去的内容写到答案区。') },
    {
      name: t('图片和附件'),
      note: t('在编辑处拖入文件，或右键选择「插入附件…」。文件复制到资料库，图片拖动右下角可调整大小。'),
    },
  ];
  for (const { name, lines, note } of samples) {
    const item = document.createElement('section');
    item.className = 'markdown-help-example';
    const heading = document.createElement('h4');
    heading.textContent = name;
    item.append(heading);
    if (lines) {
      const source = lines.join('\n');
      const block = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = source;
      block.append(code);
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = t('复制代码');
      let reset: ReturnType<typeof setTimeout> | undefined;
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(source);
          copy.textContent = t('已复制');
        } catch {
          copy.textContent = t('复制失败');
        }
        clearTimeout(reset);
        reset = setTimeout(() => {
          copy.textContent = t('复制代码');
        }, 1500);
      };
      const area = document.createElement('div');
      area.className = 'markdown-help-source';
      area.append(block, copy);
      item.append(area);
    }
    if (note) item.append(preferenceHint(note));
    guide.append(item);
  }
  return guide;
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
