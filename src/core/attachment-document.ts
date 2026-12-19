/** 定义正文附件对象和编辑文档的公共表示。 */
import { parser as markdownParser } from '@lezer/markdown';
import { assetEmbeds, formatAssetEmbed, parseAssetEmbed, validImageBox, type AssetEmbed } from './image-occlusion';

export const attachmentCharacter = '\uFFFC';
export interface AttachmentObject {
  at: number;
  embed: AssetEmbed;
}
export interface AttachmentDocument {
  text: string;
  objects: AttachmentObject[];
}
export interface CardDocuments {
  content: AttachmentDocument;
  answer: AttachmentDocument;
}

export function readLegacyDocument(source: string, exact = false): AttachmentDocument {
  if (!source.includes('![[asset:')) return { text: source, objects: [] };
  const matches = [...source.matchAll(assetEmbeds)];
  if (!matches.length) return { text: source, objects: [] };
  const needsAst = /(?:```|~~~|<[a-zA-Z]|^(?: {4}|\t))/m.test(source);
  const tree = needsAst ? markdownParser.parse(source) : null;
  const parts: string[] = [];
  let cursor = 0,
    trackedLength = 0;
  const objects: AttachmentObject[] = [];
  for (const match of matches) {
    const offset = match.index!;
    if (tree) {
      let literal = false;
      for (let node = tree.resolveInner(offset, 1); node.parent; node = node.parent) {
        if (/Code|HTMLBlock/.test(node.name)) {
          literal = true;
          break;
        }
      }
      if (literal) continue;
    }
    const embed = parseAssetEmbed(match[0]);
    if (!embed || (exact && formatAssetEmbed(embed) !== match[0])) continue;
    const seg = source.slice(cursor, offset);
    if (seg) {
      parts.push(seg);
      trackedLength += seg.length;
    }
    objects.push({ at: trackedLength, embed });
    parts.push(attachmentCharacter);
    trackedLength += 1;
    cursor = offset + match[0].length;
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  return { text: parts.join(''), objects };
}

export function readStoredDocument(text: string, encoded: unknown): AttachmentDocument {
  return {
    text,
    objects: typeof encoded === 'string' && encoded !== '[]' ? (JSON.parse(encoded) as AttachmentObject[]) : [],
  };
}

export function cardDocuments(content: string, answer: string, documents?: CardDocuments): CardDocuments {
  return {
    content: documents?.content ?? readLegacyDocument(content),
    answer: documents?.answer ?? readLegacyDocument(answer),
  };
}

export function projectDocument(document: AttachmentDocument): string {
  if (!document.objects.length) return document.text;
  const parts: string[] = [];
  let cursor = 0;
  for (const { at, embed } of document.objects) {
    if (at > cursor) parts.push(document.text.slice(cursor, at));
    parts.push(formatAssetEmbed(embed));
    cursor = at + 1;
  }
  if (cursor < document.text.length) parts.push(document.text.slice(cursor));
  return parts.join('');
}

export function projectedOffset(objects: readonly AttachmentObject[], offset: number): number {
  let result = offset;
  for (const { at, embed } of objects) {
    if (at >= offset) break;
    result += formatAssetEmbed(embed).length - 1;
  }
  return result;
}

export function documentOffset(objects: readonly AttachmentObject[], offset: number, after = false): number {
  let expansion = 0;
  for (const { at, embed } of objects) {
    const start = at + expansion;
    if (offset <= start) break;
    const length = formatAssetEmbed(embed).length;
    if (offset < start + length) return at + Number(after);
    expansion += length - 1;
  }
  return offset - expansion;
}

export function validAttachmentDocument(document: AttachmentDocument): boolean {
  if (!document || typeof document.text !== 'string' || !Array.isArray(document.objects)) return false;
  let last = -1;
  for (const entry of document.objects) {
    if (!entry || !Number.isInteger(entry.at) || entry.at <= last || document.text[entry.at] !== attachmentCharacter)
      return false;
    const embed = entry.embed;
    if (
      !embed ||
      typeof embed.assetId !== 'string' ||
      !/^[a-f0-9]{64}$/.test(embed.assetId) ||
      typeof embed.display !== 'string' ||
      !Array.isArray(embed.boxes) ||
      !embed.boxes.every(validImageBox) ||
      !(embed.mask === null || validImageBox(embed.mask)) ||
      (embed.name !== undefined && typeof embed.name !== 'string')
    )
      return false;
    last = entry.at;
  }
  return true;
}
