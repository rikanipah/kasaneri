/** Anki 压缩包（.apkg/.colpkg）解压、媒体索引解析与 HTML/模板转 Markdown 辅助。 */
import { readFileSync } from 'node:fs';
import { inflateRawSync, zstdDecompressSync } from 'node:zlib';
import { t } from '../../core/i18n';

import type { SQLOutputValue, StatementSync } from 'node:sqlite';

type Row = Record<string, SQLOutputValue>;

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export function maybeDecompressZstd(buf: Buffer, check?: () => void): Buffer {
  if (buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC)) {
    check?.();
    return Buffer.from(zstdDecompressSync(buf));
  }
  return buf;
}

/** 极简零依赖 ZIP 读取器（支持 STORE 与 DEFLATE，拒绝路径穿越）。 */
export function readZipEntries(archivePath: string, check?: () => void): Map<string, Buffer> {
  check?.();
  const buf = readFileSync(archivePath);
  let eocd = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    check?.();
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw Error(t('无效的 Anki 压缩包文件。'));
  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    check?.();
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (!name || name.endsWith('/') || name.includes('..') || name.startsWith('/')) continue;
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compSize);
    if (method === 0) entries.set(name, Buffer.from(raw));
    else if (method === 8) {
      check?.();
      entries.set(name, inflateRawSync(raw));
    }
  }
  return entries;
}

/** 解析新版 Anki 23.10+ protobuf MediaEntries（repeated field 1: message { field 1: string name }）。 */
function parseMediaProtobuf(data: Buffer, check?: () => void): Map<string, string> {
  const result = new Map<string, string>();
  const readVarint = (b: Buffer, off: number): [number, number] => {
    let val = 0,
      shift = 0,
      i = off;
    while (i < b.length) {
      const byte = b[i++]!;
      val += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
    }
    return [val, i];
  };
  let pos = 0,
    index = 0;
  while (pos < data.length) {
    check?.();
    const [tag, next] = readVarint(data, pos);
    pos = next;
    const field = tag >>> 3,
      wire = tag & 7;
    if (wire === 2) {
      const [len, start] = readVarint(data, pos);
      const slice = data.subarray(start, start + len);
      pos = start + len;
      if (field === 1) {
        let ep = 0,
          name = '';
        while (ep < slice.length) {
          check?.();
          const [etag, enext] = readVarint(slice, ep);
          ep = enext;
          const efield = etag >>> 3,
            ewire = etag & 7;
          if (ewire === 2) {
            const [elen, estart] = readVarint(slice, ep);
            if (efield === 1) name = slice.subarray(estart, estart + elen).toString('utf8');
            ep = estart + elen;
          } else if (ewire === 0) {
            [, ep] = readVarint(slice, ep);
          } else if (ewire === 1) ep += 8;
          else if (ewire === 5) ep += 4;
          else break;
        }
        if (name) result.set(name, String(index));
        index += 1;
      }
    } else if (wire === 0) {
      [, pos] = readVarint(data, pos);
    } else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else break;
  }
  return result;
}

export function parseMediaIndex(raw: Buffer, check?: () => void): Map<string, string> {
  const data = maybeDecompressZstd(raw, check);
  const text = data.toString('utf8').trim();
  if (text.startsWith('{')) {
    const obj = JSON.parse(text) as Record<string, string>;
    const map = new Map<string, string>();
    for (const [key, name] of Object.entries(obj)) {
      check?.();
      if (typeof name === 'string' && name) map.set(name, key);
    }
    return map;
  }
  return parseMediaProtobuf(data, check);
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)));
}

export function htmlToMarkdown(html: string, registerMedia: (name: string) => string): string {
  if (!html) return '';
  let text = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\[sound:([^\]]+)\]/gi, (_, name: string) => registerMedia(name.trim()))
    .replace(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi, (_, a, b, c) => {
      let src = (a || b || c || '').trim();
      if (!src) return '';
      if (src.startsWith('//')) src = 'https:' + src;
      if (/^(https?:|data:)/i.test(src)) {
        const safe = src.startsWith('data:') ? src : src.replace(/\(/g, '%28').replace(/\)/g, '%29');
        return `![](${safe})`;
      }
      return registerMedia(src);
    })
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, inner: string) => `$${inner.trim()}$`)
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, inner: string) => `\n$$\n${inner.trim()}\n$$\n`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<(?:b|strong)\b[^>]*>([\s\S]*?)<\/(?:b|strong)>/gi, '**$1**')
    .replace(/<(?:i|em)\b[^>]*>([\s\S]*?)<\/(?:i|em)>/gi, '*$1*')
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<hr\s*\/?>/gi, '\n---\n')
    .replace(/<[^>]+>/g, '');
  text = decodeHtmlEntities(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

export function renderClozeSide(source: string, ord: number, reveal: boolean): string {
  const target = ord + 1;
  return source.replace(
    /\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g,
    (_, num: string, body: string, hint?: string) => {
      if (Number(num) !== target) return body;
      if (reveal) return `**${body}**`;
      return hint ? `[${hint}]` : '[...]';
    },
  );
}

export function renderTemplate(template: string, fields: Map<string, string>, frontSide = ''): string {
  let out = template.replace(/\{\{FrontSide\}\}/g, frontSide);
  // 条件块 {{#Field}}...{{/Field}} 与 {{^Field}}...{{/Field}}
  for (let pass = 0; pass < 3; pass += 1) {
    out = out.replace(
      /\{\{([#^])([^}]+)\}\}([\s\S]*?)\{\{\/\2\}\}/g,
      (_, op: string, rawName: string, inner: string) => {
        const val = (fields.get(rawName.trim()) ?? '').trim();
        return (op === '#' ? Boolean(val) : !val) ? inner : '';
      },
    );
  }
  out = out.replace(/\{\{(?:[^}:]+:)?([^}]+)\}\}/g, (_, rawName: string) => {
    const name = rawName.trim();
    if (name === 'Tags' || name === 'Deck' || name === 'Subdeck' || name === 'Type') return '';
    return fields.get(name) ?? '';
  });
  return out;
}

export function titleFromText(text: string, fallback: string): string {
  const plain = text
    .replace(/!\[\[asset:[a-f0-9]{64}(?:\|[^\]]*)?\]\]/g, '')
    .replace(/[*_\x60#>-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (plain || fallback).slice(0, 60);
}

export function isAnkiDefaultDeck(deckId: string, name: string): boolean {
  return deckId === '1' || name === 'Default' || name === '默认';
}

interface ParsedDeck {
  id: string;
  name: string;
  conf: string;
  desiredRetention?: number;
}
interface ParsedModel {
  id: string;
  isCloze: boolean;
  fields: string[];
  templates: Array<{ qfmt: string; afmt: string }>;
}

const hasConfig = "SELECT 1 FROM pragma_table_info('col') WHERE name='conf'";
const readConfig = 'SELECT conf FROM col LIMIT 1';
const colMeta = 'SELECT crt, decks, dconf, models FROM col LIMIT 1';
const hasDecks = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='decks'";
const allDecks = 'SELECT id, name FROM decks';
const hasModels = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='notetypes'";
const allFields = 'SELECT ntid, ord, name FROM fields ORDER BY ntid, ord';
const allTemplates = 'SELECT ntid, ord, name FROM templates ORDER BY ntid, ord';
const allModels = 'SELECT id, name FROM notetypes';
type AnkiMetadataReader = {
  prepare(
    sql: typeof colMeta | typeof hasConfig | typeof readConfig | typeof hasDecks | typeof hasModels,
  ): Pick<StatementSync, 'get'>;
  prepare(sql: typeof allDecks | typeof allFields | typeof allTemplates | typeof allModels): Pick<StatementSync, 'all'>;
};

export function readAnkiCollectionMeta(
  ankiDb: AnkiMetadataReader,
  check?: () => void,
): {
  crt: number;
  creationOffset?: number;
  decks: ParsedDeck[];
  deckConfigs: Map<string, Row>;
  models: Map<string, ParsedModel>;
} {
  check?.();
  const col = ankiDb.prepare(colMeta).get() as Row | undefined;
  if (!col) throw Error(t('Anki 数据库缺少 col 表。'));
  const crt = Number(col.crt || 0);
  let creationOffset: number | undefined;
  if (ankiDb.prepare(hasConfig).get()) {
    const conf = ankiDb.prepare(readConfig).get()?.conf;
    try {
      const offset = JSON.parse(String(conf ?? '{}'))?.creationOffset;
      if (Number.isInteger(offset) && Math.abs(offset) <= 14 * 60) creationOffset = offset;
    } catch {
      // 早期集合可能没有有效的创建时区，按本地日期回读。
    }
  }
  const deckMap = new Map<string, ParsedDeck>();
  const rawDecks = JSON.parse(String(col.decks || '{}')) as Record<string, Row>;
  for (const [key, d] of Object.entries(rawDecks)) {
    check?.();
    const id = String(d.id ?? key);
    deckMap.set(id, {
      id,
      name: String(d.name || 'Default'),
      conf: String(d.conf ?? '1'),
      desiredRetention: typeof d.desiredRetention === 'number' ? d.desiredRetention : undefined,
    });
  }
  const hasDecksTable = ankiDb.prepare(hasDecks).get();
  if (hasDecksTable) {
    for (const row of ankiDb.prepare(allDecks).all() as Row[]) {
      check?.();
      const id = String(row.id);
      const name = String(row.name || 'Default').replace(/\x1f/g, '::');
      if (!deckMap.has(id)) deckMap.set(id, { id, name, conf: '1' });
      else deckMap.get(id)!.name = name;
    }
  }
  const deckConfigs = new Map<string, Row>();
  const rawDconf = JSON.parse(String(col.dconf || '{}')) as Record<string, Row>;
  for (const [key, cfg] of Object.entries(rawDconf)) {
    check?.();
    deckConfigs.set(String(cfg.id ?? key), cfg);
  }

  const models = new Map<string, ParsedModel>();
  const rawModels = JSON.parse(String(col.models || '{}')) as Record<string, Row>;
  for (const [key, m] of Object.entries(rawModels)) {
    check?.();
    const id = String(m.id ?? key);
    models.set(id, {
      id,
      isCloze: Number(m.type) === 1,
      fields: Array.isArray(m.flds) ? m.flds.map((f: Row) => String(f.name || '')) : [],
      templates: Array.isArray(m.tmpls)
        ? m.tmpls.map((tp: Row) => ({ qfmt: String(tp.qfmt || ''), afmt: String(tp.afmt || '') }))
        : [],
    });
  }
  const hasNotetypes = ankiDb.prepare(hasModels).get();
  if (hasNotetypes && !models.size) {
    const fieldRows = ankiDb.prepare(allFields).all() as Row[];
    const tmplRows = ankiDb.prepare(allTemplates).all() as Row[];
    const fieldsByModel = new Map<string, string[]>();
    for (const f of fieldRows) {
      check?.();
      const k = String(f.ntid);
      const arr = fieldsByModel.get(k) || [];
      arr.push(String(f.name || ''));
      fieldsByModel.set(k, arr);
    }
    for (const nt of ankiDb.prepare(allModels).all() as Row[]) {
      check?.();
      const id = String(nt.id);
      const tmpls = tmplRows.filter(r => String(r.ntid) === id).map(() => ({ qfmt: '', afmt: '' }));
      models.set(id, {
        id,
        isCloze: /cloze/i.test(String(nt.name || '')),
        fields: fieldsByModel.get(id) || ['Front', 'Back'],
        templates: tmpls,
      });
    }
  }
  return { crt, creationOffset, decks: [...deckMap.values()], deckConfigs, models };
}

/** 从 .apkg/.colpkg 或本机 Anki 配置目录直接导入到复习区（待办区归入「默认」且不开启待办推送）。 */
