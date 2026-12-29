/** 卡片内容冲突的段落级差异：按空行与附件切分块，安全渲染富文本并在差异块加 kn-conflict-diff。 */
import MarkdownIt from 'markdown-it';
import { parseAssetEmbed } from '../../core/image-occlusion';

export const CONFLICT_DIFF_CLASS = 'kn-conflict-diff';

export interface ParagraphBlock {
  kind: 'text' | 'attachment';
  text: string;
}

export interface ParagraphDiff {
  leftDiff: Set<number>;
  rightDiff: Set<number>;
}

const embedPattern = /!\[\[asset:[a-f0-9]{64}(?:\|[^\]\r\n]*)?\]\]/g;
const fenceOpenPattern = /^ {0,3}(`{3,}|~{3,})/;
const imageNamePattern = /\.(?:png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const audioNamePattern = /\.(?:mp3|wav|ogg|m4a|flac|aac|opus)$/i;
const videoNamePattern = /\.(?:mp4|webm|mov|mkv|ogv)$/i;

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true }).disable('code');
// 与编辑器一致识别 file:// 链接文本；渲染时所有链接只保留文字，不生成可点击的 href。
const defaultValidateLink = markdown.validateLink.bind(markdown);
markdown.validateLink = (url: string) => defaultValidateLink(url) || /^file:\/\//i.test(url);

// 与编辑器一致的高亮语法 ==文字==，转为 <mark> 保留原高亮效果。
markdown.inline.ruler.before('emphasis', 'kasaneri_highlight', (state, silent) => {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 0x3d || state.src.charCodeAt(start + 1) !== 0x3d) return false;
  const end = state.src.indexOf('==', start + 2);
  if (end < 0 || end + 2 > state.posMax) return false;
  const body = state.src.slice(start + 2, end);
  if (!body || !body.trim() || body !== body.trim()) return false;
  if (!silent) {
    state.push('mark_open', 'mark', 1);
    const savedPos = state.pos;
    const savedMax = state.posMax;
    state.pos = start + 2;
    state.posMax = end;
    state.md.inline.tokenize(state);
    state.pos = savedPos;
    state.posMax = savedMax;
    state.push('mark_close', 'mark', -1);
  }
  state.pos = end + 2;
  return true;
});

type MdToken = ReturnType<InstanceType<typeof MarkdownIt>['parse']>[number];

/** 按空行切分段落；围栏代码块保持整体，附件引用独立成块，不拆进正文段落。 */
export function splitParagraphBlocks(text: string): ParagraphBlock[] {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!source.trim()) return [];
  const lines = source.split('\n');
  const blocks: ParagraphBlock[] = [];
  let paragraph: string[] = [];
  let fence: { length: number; close: RegExp } | null = null;
  let fenced: string[] = [];
  const flush = () => {
    if (!paragraph.length) return;
    const value = paragraph.join('\n').trim();
    paragraph = [];
    if (value) blocks.push({ kind: 'text', text: value });
  };
  for (const line of lines) {
    if (fence) {
      fenced.push(line);
      if (fence.close.test(line)) {
        blocks.push({ kind: 'text', text: fenced.join('\n') });
        fence = null;
        fenced = [];
      }
      continue;
    }
    const open = fenceOpenPattern.exec(line);
    if (open) {
      flush();
      const marker = open[1][0] === '`' ? '`' : '~';
      fence = {
        length: open[1].length,
        close: new RegExp('^ {0,3}' + marker + '{' + open[1].length + ',}\\s*$'),
      };
      fenced = [line];
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    let cursor = 0;
    for (const match of line.matchAll(embedPattern)) {
      const before = line.slice(cursor, match.index);
      if (before.trim()) {
        paragraph.push(before.trim());
        flush();
      }
      blocks.push({ kind: 'attachment', text: match[0] });
      cursor = match.index! + match[0].length;
    }
    const rest = line.slice(cursor);
    if (rest.trim()) paragraph.push(rest);
  }
  if (fenced.length) blocks.push({ kind: 'text', text: fenced.join('\n') });
  flush();
  return blocks;
}

/** 计算两侧块序列的差异下标集合（跳过共同前后缀后用 LCS 对齐中段）。 */
export function diffParagraphBlocks(leftBlocks: readonly string[], rightBlocks: readonly string[]): ParagraphDiff {
  const leftDiff = new Set<number>();
  const rightDiff = new Set<number>();
  let prefix = 0;
  while (prefix < leftBlocks.length && prefix < rightBlocks.length && leftBlocks[prefix] === rightBlocks[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < leftBlocks.length - prefix &&
    suffix < rightBlocks.length - prefix &&
    leftBlocks[leftBlocks.length - 1 - suffix] === rightBlocks[rightBlocks.length - 1 - suffix]
  ) {
    suffix++;
  }
  const aLen = leftBlocks.length - prefix - suffix;
  const bLen = rightBlocks.length - prefix - suffix;
  if (aLen <= 0 && bLen <= 0) return { leftDiff, rightDiff };
  if (aLen * bLen <= 40000) {
    const dp: number[][] = Array.from({ length: aLen + 1 }, () => new Array<number>(bLen + 1).fill(0));
    for (let i = aLen - 1; i >= 0; i--) {
      for (let j = bLen - 1; j >= 0; j--) {
        dp[i][j] =
          leftBlocks[prefix + i] === rightBlocks[prefix + j]
            ? dp[i + 1][j + 1] + 1
            : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < aLen && j < bLen) {
      if (leftBlocks[prefix + i] === rightBlocks[prefix + j]) {
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        leftDiff.add(prefix + i);
        i++;
      } else {
        rightDiff.add(prefix + j);
        j++;
      }
    }
    while (i < aLen) leftDiff.add(prefix + i++);
    while (j < bLen) rightDiff.add(prefix + j++);
    return { leftDiff, rightDiff };
  }
  for (let i = prefix; i < leftBlocks.length - suffix; i++) leftDiff.add(i);
  for (let j = prefix; j < rightBlocks.length - suffix; j++) rightDiff.add(j);
  return { leftDiff, rightDiff };
}

/** 按同一套切块规则比较左右全文，返回两侧差异块下标。 */
export function diffParagraphs(leftText: string, rightText: string): ParagraphDiff {
  return diffParagraphBlocks(
    splitParagraphBlocks(leftText).map(block => block.text),
    splitParagraphBlocks(rightText).map(block => block.text),
  );
}

function appendChild(parent: HTMLElement, tag: string): HTMLElement {
  const el = document.createElement(tag);
  parent.append(el);
  return el;
}

/** 将行内 token 写入 DOM：只生成白名单元素，原始 HTML 一律按文本显示，链接只保留文字不可点击。 */
function appendInline(parent: HTMLElement, tokens: readonly MdToken[] | null | undefined): void {
  if (!tokens) return;
  const stack: HTMLElement[] = [parent];
  const current = () => stack[stack.length - 1]!;
  for (const token of tokens) {
    switch (token.type) {
      case 'text':
        current().append(document.createTextNode(token.content));
        break;
      case 'code_inline': {
        const code = document.createElement('code');
        code.textContent = token.content;
        current().append(code);
        break;
      }
      case 'strong_open':
        stack.push(appendChild(current(), 'strong'));
        break;
      case 'em_open':
        stack.push(appendChild(current(), 'em'));
        break;
      case 's_open':
        stack.push(appendChild(current(), 's'));
        break;
      case 'mark_open':
        stack.push(appendChild(current(), 'mark'));
        break;
      case 'link_open': {
        const el = appendChild(current(), 'span');
        el.className = 'sync-link';
        stack.push(el);
        break;
      }
      case 'image': {
        const childrenText = (token.children ?? []).map(child => String(child.content ?? '')).join('');
        const attrAlt = token.attrGet('alt');
        const alt = (childrenText || (typeof attrAlt === 'string' ? attrAlt : '')).trim();
        const el = document.createElement('span');
        el.className = 'sync-inline-image';
        el.textContent = alt || '图片';
        current().append(el);
        break;
      }
      case 'softbreak':
        current().append(document.createTextNode('\n'));
        break;
      case 'hardbreak':
        current().append(document.createElement('br'));
        break;
      case 'html_inline':
        current().append(document.createTextNode(token.content));
        break;
      case 'strong_close':
      case 'em_close':
      case 's_close':
      case 'mark_close':
      case 'link_close':
        if (stack.length > 1) stack.pop();
        break;
      default:
        if (token.children?.length) appendInline(current(), token.children);
        else if (token.content) current().append(document.createTextNode(token.content));
    }
  }
}

const blockTags: Record<string, string> = {
  paragraph_open: 'p',
  blockquote_open: 'blockquote',
  bullet_list_open: 'ul',
  ordered_list_open: 'ol',
  list_item_open: 'li',
  table_open: 'table',
  thead_open: 'thead',
  tbody_open: 'tbody',
  tr_open: 'tr',
  th_open: 'th',
  td_open: 'td',
};

/** 将块级 token 写入容器：仅生成白名单元素，脚本、事件属性与内联 HTML 不会进入 DOM。 */
function appendBlockTokens(parent: HTMLElement, tokens: readonly MdToken[]): void {
  const stack: HTMLElement[] = [parent];
  const current = () => stack[stack.length - 1]!;
  for (const token of tokens) {
    const type = token.type;
    if (type === 'inline') {
      appendInline(current(), token.children);
      continue;
    }
    if (type === 'heading_open') {
      const level = /^h[1-6]$/.test(token.tag) ? token.tag : 'p';
      stack.push(appendChild(current(), level));
      continue;
    }
    if (Object.hasOwn(blockTags, type)) {
      if (token.hidden) {
        stack.push(current());
        continue;
      }
      const el = appendChild(current(), blockTags[type]!);
      if (type === 'ordered_list_open') {
        const start = token.attrGet('start');
        if (start != null && String(start) !== '1') el.setAttribute('start', String(start));
      }
      if (type === 'th_open' || type === 'td_open') {
        const style = token.attrGet('style');
        const align = /text-align:(left|center|right)/.exec(typeof style === 'string' ? style : '');
        if (align) el.setAttribute('style', 'text-align:' + align[1]);
      }
      stack.push(el);
      continue;
    }
    if (type.endsWith('_close')) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    if (type === 'hr') {
      current().append(document.createElement('hr'));
    } else if (type === 'fence' || type === 'code_block') {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      const lang = type === 'fence' ? (token.info ?? '').trim().split(/\s+/)[0] : '';
      if (lang && /^[\w+#.-]+$/.test(lang)) code.className = 'language-' + lang;
      code.textContent = token.content;
      pre.append(code);
      current().append(pre);
    } else if (type === 'html_block') {
      current().append(document.createTextNode(token.content));
    } else if (token.children?.length) {
      appendInline(current(), token.children);
    }
  }
}

function attachmentMediaUrl(assetId: string): string | null {
  try {
    const host = (globalThis as { reading?: { mediaUrl?: (id: string) => string } }).reading;
    const url = host?.mediaUrl?.(assetId);
    return typeof url === 'string' && url ? url : null;
  } catch {
    return null;
  }
}

function renderAttachmentBlock(block: ParagraphBlock, diff: boolean): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'sync-paragraph sync-attachment' + (diff ? ' ' + CONFLICT_DIFF_CLASS : '');
  const embed = parseAssetEmbed(block.text);
  if (!embed) {
    wrapper.textContent = block.text;
    return wrapper;
  }
  const filename = embed.name || embed.display || embed.assetId.slice(0, 8);
  wrapper.setAttribute('data-asset-id', embed.assetId);
  const fallback = () => {
    const chip = document.createElement('div');
    chip.className = 'sync-attachment-chip';
    chip.textContent = filename;
    return chip;
  };
  const url = attachmentMediaUrl(embed.assetId);
  if (!url) {
    wrapper.append(fallback());
    return wrapper;
  }
  if (imageNamePattern.test(filename)) {
    const img = document.createElement('img');
    img.className = 'sync-attachment-media';
    img.setAttribute('src', url);
    img.setAttribute('alt', filename);
    img.setAttribute('loading', 'lazy');
    img.onerror = () => img.replaceWith(fallback());
    wrapper.append(img);
  } else if (audioNamePattern.test(filename) || videoNamePattern.test(filename)) {
    const tag = audioNamePattern.test(filename) ? 'audio' : 'video';
    const media = document.createElement(tag);
    media.className = 'sync-attachment-media';
    media.setAttribute('src', url);
    media.setAttribute('controls', '');
    media.onerror = () => media.replaceWith(fallback());
    wrapper.append(media);
  } else {
    wrapper.append(fallback());
  }
  return wrapper;
}

/** 渲染单个段落块；差异块整体加 kn-conflict-diff，块内格式、高亮与附件保持原样。 */
export function renderParagraphBlock(block: ParagraphBlock, diff: boolean): HTMLElement {
  if (block.kind === 'attachment') return renderAttachmentBlock(block, diff);
  const wrapper = document.createElement('div');
  wrapper.className = 'sync-paragraph' + (diff ? ' ' + CONFLICT_DIFF_CLASS : '');
  const tokens = markdown.parse(block.text, {});
  appendBlockTokens(wrapper, tokens);
  return wrapper;
}

/** 渲染正文或答案整侧区域，与 diffParagraphs 使用同一套切块下标。 */
export function renderParagraphRegion(
  text: string,
  diff: ReadonlySet<number>,
  options: { isAnswer?: boolean } = {},
): HTMLElement {
  const region = document.createElement('div');
  region.className = 'sync-editor-region' + (options.isAnswer ? ' is-answer' : '');
  const blocks = splitParagraphBlocks(text);
  blocks.forEach((block, idx) => region.append(renderParagraphBlock(block, diff.has(idx))));
  return region;
}
