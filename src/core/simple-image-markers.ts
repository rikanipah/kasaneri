/** 只识别离线端可按原文逐区核对的图片引用。实际文件校验由各端存储层负责。 */
export const simpleImageMarker =
  /!\[\[asset:([a-f0-9]{64})(?:\|([1-9]\d{0,3}))?(?:\|ir-name=(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-Fa-f]{2}){1,255})?\]\]/g;
const complex =
  /\uFFFC|ir-mask|ir-boxes|[<>\x60\\$\[\]\uE000\uE001]|~~~|(?:^|[\r\n])(?: {4}| {0,3}\t)|(?:https?|file|data|javascript|blob|content):|&(?:#|[a-z]+;)/i;

type Marker = { raw: string; asset: string };
type Sections = { content: string; answer: string; sourceId?: unknown; anchor?: unknown };

// 保留原始宽度、名称编码、顺序和重复项。任一区域有遮挡或语法歧义，另一面也不能使用裸图。
export function simpleImageMarkers(card: Sections): Marker[][] | null {
  if (card.sourceId != null || card.anchor != null) return null;
  let count = 0;
  const sections: Marker[][] = [];
  for (const raw of [card.content, card.answer]) {
    if (/ir-mask|ir-boxes/i.test(raw)) return null;
    const markers: Marker[] = [];
    const rest = String(raw || '').replace(simpleImageMarker, (raw, asset: string) => {
      if (++count <= 8) markers.push({ raw, asset });
      return 'x';
    });
    if (count > 8 || complex.test(rest)) return null;
    sections.push(markers);
  }
  return sections;
}

type DisplayPart = { asset: string; width: string } | { formula: string };
type ImageDisplay = { source: string; parts: DisplayPart[] };

// 展示与删除授权分开。只识别完整的同行语法和独立围栏，保留代码、转义与普通链接的原文。
const fence = /^ {0,3}(\x60{3}|~~~)[A-Za-z0-9_-]{0,32} *$/;
const closing = /^ {0,3}(\x60{3}|~~~) *$/;
const span = new RegExp(
  [
    /\x60[^\x60\r\n]+\x60/.source,
    /\$\$[A-Za-z0-9_{}^\\+*/(),.=: |\-]{1,512}\$\$|\$[A-Za-z0-9_{}^\\+*/(),.=: |\-]{1,512}\$/.source,
    /(?<!!)\[[^\[\]\\\x60$<>!]{1,128}\]\((?:https?:\/\/|#)[A-Za-z0-9_./#%?=:+\-]{1,512}\)/.source,
    /\\?/.source + simpleImageMarker.source,
  ].join('|'),
  'g',
);

function displaySection(raw: string): ImageDisplay | null {
  if (/\uFFFC|ir-mask|ir-boxes|[\uE000\uE001]|&(?:#|[a-z]+;)/i.test(raw)) return null;
  let delimiter = '';
  let mixed = false;
  const parts: DisplayPart[] = [];
  const lines = raw.split(/\r\n?|\n/);
  for (const [index, line] of lines.entries()) {
    if (delimiter) {
      if (closing.exec(line)?.[1] === delimiter) delimiter = '';
      else if (/\x60{3}|~~~/.test(line)) return null;
      continue;
    }
    const open = fence.exec(line);
    if (open) {
      delimiter = open[1];
      mixed = true;
      continue;
    }
    if (/\x60\x60|~~~/.test(line)) return null;
    let source = '';
    let end = 0;
    const rest = line.replace(span, (text: string, asset: string, width: string, at: number) => {
      source += line.slice(end, at);
      end = at + text.length;
      if (!asset || text.startsWith('\\')) mixed = true;
      if (text.startsWith('!') || text.startsWith('$')) {
        source += '\uE000' + parts.length + '\uE001';
        parts.push(asset ? { asset, width } : { formula: text });
      } else source += text;
      return 'x';
    });
    if (complex.test(rest)) return null;
    lines[index] = source + line.slice(end);
  }
  if (delimiter || (mixed && !parts.some(part => 'asset' in part))) return null;
  return { source: lines.join('\n'), parts };
}

// 另一面只有代码、转义或可疑文字时仍按整卡拒绝。不得借题面的授权取得答案图片。
export function imageDisplay(card: Sections, section: 'content' | 'answer'): ImageDisplay | null {
  if (card.sourceId != null || card.anchor != null) return null;
  const content = displaySection(card.content || '');
  if (!content) return null;
  const answer = displaySection(card.answer || '');
  if (!answer) return null;
  const count = (display: ImageDisplay) => display.parts.filter(part => 'asset' in part).length;
  if (count(content) + count(answer) > 8) return null;
  return section === 'content' ? content : answer;
}
