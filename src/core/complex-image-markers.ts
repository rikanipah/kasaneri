/** 识别含混排语法与合法图片遮挡的离线卡片图片引用与展示片段。 */
import { parseAssetEmbed, validImageBox, type ImageBox } from './image-occlusion';

export type ComplexImageMarker = {
  raw: string;
  asset: string;
  width?: string;
  mask?: ImageBox | null;
  boxes?: ImageBox[];
};

export type ComplexImageSections = {
  content: string;
  answer: string;
  sourceId?: unknown;
  anchor?: unknown;
};

export type ComplexDisplayPart =
  | { asset: string; width: string; mask?: ImageBox | null; boxes?: ImageBox[] }
  | { formula: string };

export type ComplexImageDisplay = {
  source: string;
  parts: ComplexDisplayPart[];
  hasOcclusion: boolean;
};

const MAX_CARD_IMAGES = 8;
const MAX_OCCLUSION_BOXES = 64;

const widthPattern = /^[1-9]\d{0,3}$/;
const safeNamePattern = /^(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-Fa-f]{2}){1,255}$/;
const boxRawPattern = /^[a-f0-9-]{36}(?:,\d+(?:\.\d+)?(?:[eE][+-]?\d+)?){4}$/;
const embedExact = /^!\[\[asset:([a-f0-9]{64})(?:\|([^\]\r\n]*))?\]\]$/;
const embedToken = /!\[\[asset:[a-f0-9]{64}(?:\|[^\]\r\n]*)?\]\]/;
const rawForbidden = /\uFFFC|[\uE000\uE001]|&(?:#|[a-z]+;)/i;
const occlusionWord = /ir-mask|ir-boxes/i;
const complex =
  /\uFFFC|ir-mask|ir-boxes|[<>\x60\\$\[\]\uE000\uE001]|~~~|(?:^|[\r\n])(?: {4}| {0,3}\t)|(?:https?|file|data|javascript|blob|content):|&(?:#|[a-z]+;)/i;
const fence = /^ {0,3}(\x60{3}|~~~)[A-Za-z0-9_-]{0,32} *$/;
const closing = /^ {0,3}(\x60{3}|~~~) *$/;
const span = new RegExp(
  [
    /\x60[^\x60\r\n]+\x60/.source,
    /\$\$[A-Za-z0-9_{}^\\+*/(),.=: |\-]{1,512}\$\$|\$[A-Za-z0-9_{}^\\+*/(),.=: |\-]{1,512}\$/.source,
    /(?<!!)\[[^\[\]\\\x60$<>!]{1,128}\]\((?:https?:\/\/|#)[A-Za-z0-9_./#%?=:+\-]{1,512}\)/.source,
    /\\?/.source + embedToken.source,
  ].join('|'),
  'g',
);

type AnchorRangeCandidate = { start?: unknown; end?: unknown };
type AnchorCandidate = {
  quote?: unknown;
  prefix?: unknown;
  suffix?: unknown;
  start?: unknown;
  section?: unknown;
  highlight?: unknown;
  stamp?: unknown;
  ranges?: unknown;
  nodeId?: unknown;
};

const validHighlights = new Set(['extract', 'cloze', 'topic']);

function validAnchor(anchor: unknown): boolean {
  if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) return false;
  const value = anchor as AnchorCandidate;
  if (typeof value.quote !== 'string' || typeof value.prefix !== 'string' || typeof value.suffix !== 'string')
    return false;
  if (
    value.start !== undefined &&
    (typeof value.start !== 'number' || !Number.isSafeInteger(value.start) || value.start < 0)
  )
    return false;
  if (value.section !== undefined && value.section !== 'question' && value.section !== 'answer') return false;
  if (value.highlight !== undefined && (typeof value.highlight !== 'string' || !validHighlights.has(value.highlight)))
    return false;
  if (value.stamp !== undefined && typeof value.stamp !== 'string') return false;
  if (value.nodeId !== undefined && (typeof value.nodeId !== 'string' || !value.nodeId)) return false;
  if (value.ranges !== undefined) {
    if (!Array.isArray(value.ranges)) return false;
    for (const item of value.ranges) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const range = item as AnchorRangeCandidate;
      if (
        typeof range.start !== 'number' ||
        typeof range.end !== 'number' ||
        !Number.isSafeInteger(range.start) ||
        !Number.isSafeInteger(range.end) ||
        range.start < 0 ||
        range.end < range.start
      )
        return false;
    }
  }
  return true;
}

function parseComplexMarker(raw: string): ComplexImageMarker | null {
  const match = embedExact.exec(raw);
  if (!match) return null;
  const asset = match[1];
  const optionText = match[2];
  if (optionText === undefined) return { raw, asset };
  if (!optionText) return null;
  const segments = optionText.split('|');
  if (segments.some(part => !part)) return null;
  const embed = parseAssetEmbed(raw);
  if (!embed || embed.assetId !== asset) return null;

  let index = segments.length - 1;
  let mask: ImageBox | undefined;
  let boxes: ImageBox[] | undefined;

  const tail = segments[index];
  if (tail.startsWith('ir-mask=')) {
    const rawBox = tail.slice('ir-mask='.length);
    if (!boxRawPattern.test(rawBox) || !embed.mask || !validImageBox(embed.mask)) return null;
    mask = embed.mask;
    index -= 1;
  } else if (tail.startsWith('ir-boxes=')) {
    const rawBoxes = tail.slice('ir-boxes='.length).split(';');
    if (
      !rawBoxes.length ||
      rawBoxes.length > MAX_OCCLUSION_BOXES ||
      rawBoxes.length !== embed.boxes.length ||
      !rawBoxes.every(item => boxRawPattern.test(item)) ||
      !embed.boxes.every(validImageBox) ||
      new Set(embed.boxes.map(box => box.id)).size !== embed.boxes.length
    )
      return null;
    boxes = embed.boxes;
    index -= 1;
  }

  if (index >= 0 && segments[index].startsWith('ir-name=')) {
    const rawName = segments[index].slice('ir-name='.length);
    if (!safeNamePattern.test(rawName) || occlusionWord.test(rawName)) return null;
    index -= 1;
  }

  let width: string | undefined;
  if (index >= 0) {
    if (index !== 0 || !widthPattern.test(segments[0])) return null;
    width = segments[0];
  }

  return {
    raw,
    asset,
    ...(width ? { width } : {}),
    ...(mask ? { mask } : {}),
    ...(boxes ? { boxes } : {}),
  };
}

type ParsedSection = ComplexImageDisplay & { markers: ComplexImageMarker[] };

function parseSection(raw: string): ParsedSection | null {
  if (rawForbidden.test(raw)) return null;
  let delimiter = '';
  let mixed = false;
  let hasOcclusion = false;
  const parts: ComplexDisplayPart[] = [];
  const markers: ComplexImageMarker[] = [];
  const lines = raw.split(/\r\n?|\n/);

  for (const [index, line] of lines.entries()) {
    if (delimiter) {
      if (occlusionWord.test(line)) return null;
      if (closing.exec(line)?.[1] === delimiter) delimiter = '';
      else if (/\x60{3}|~~~/.test(line)) return null;
      continue;
    }
    const open = fence.exec(line);
    if (open) {
      if (occlusionWord.test(line)) return null;
      delimiter = open[1];
      mixed = true;
      continue;
    }
    if (/\x60\x60|~~~/.test(line)) return null;
    let source = '';
    let end = 0;
    let invalid = false;
    const rest = line.replace(span, (text: string, at: number) => {
      source += line.slice(end, at);
      end = at + text.length;
      if (text.startsWith('!')) {
        const parsed = parseComplexMarker(text);
        if (!parsed) {
          invalid = true;
          return 'x';
        }
        markers.push(parsed);
        if (parsed.mask || parsed.boxes?.length) hasOcclusion = true;
        source += '\uE000' + parts.length + '\uE001';
        parts.push({
          asset: parsed.asset,
          width: parsed.width ?? '',
          ...(parsed.mask ? { mask: parsed.mask } : {}),
          ...(parsed.boxes?.length ? { boxes: parsed.boxes } : {}),
        });
        return 'x';
      }
      if (occlusionWord.test(text)) {
        invalid = true;
        return 'x';
      }
      if (text.startsWith('\\')) {
        const escaped = parseComplexMarker(text.slice(1));
        if (!escaped || escaped.mask || escaped.boxes?.length) {
          invalid = true;
          return 'x';
        }
      }
      mixed = true;
      if (text.startsWith('$')) {
        source += '\uE000' + parts.length + '\uE001';
        parts.push({ formula: text });
      } else {
        source += text;
      }
      return 'x';
    });
    if (invalid || markers.length > MAX_CARD_IMAGES || complex.test(rest)) return null;
    lines[index] = source + line.slice(end);
  }
  if (delimiter || (mixed && !markers.length)) return null;
  return { source: lines.join('\n'), parts, markers, hasOcclusion };
}

function parseCard(card: ComplexImageSections): { content: ParsedSection; answer: ParsedSection } | null {
  if (!card) return null;
  if (card.content != null && typeof card.content !== 'string') return null;
  if (card.answer != null && typeof card.answer !== 'string') return null;
  const content = parseSection(card.content ?? '');
  if (!content) return null;
  const answer = parseSection(card.answer ?? '');
  if (!answer) return null;
  if (content.markers.length + answer.markers.length > MAX_CARD_IMAGES) return null;
  const cardHasOcclusion = content.hasOcclusion || answer.hasOcclusion;
  if (!cardHasOcclusion) {
    if (card.sourceId != null || card.anchor != null) return null;
  } else {
    if (card.sourceId != null && (typeof card.sourceId !== 'string' || !card.sourceId.trim())) return null;
    if (card.anchor != null && !validAnchor(card.anchor)) return null;
  }
  return { content, answer };
}

/** 提取卡片正反两区经严格核验的静图及合法图片遮挡标记。 */
export function complexImageMarkers(card: ComplexImageSections): [ComplexImageMarker[], ComplexImageMarker[]] | null {
  const parsed = parseCard(card);
  return parsed ? [parsed.content.markers, parsed.answer.markers] : null;
}

/** 生成指定区域的安全渲染结构，含图片宽度、合法遮挡框及行内公式占位。 */
export function complexImageDisplay(
  card: ComplexImageSections,
  section: 'content' | 'answer',
): ComplexImageDisplay | null {
  const parsed = parseCard(card);
  if (!parsed) return null;
  const chosen = section === 'content' ? parsed.content : parsed.answer;
  return { source: chosen.source, parts: chosen.parts, hasOcclusion: chosen.hasOcclusion };
}
