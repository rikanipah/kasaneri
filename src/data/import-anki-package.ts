import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inflateRawSync, zstdDecompressSync } from 'node:zlib';
import { t } from '../core/i18n';
import { DEFAULT_REVIEW_DECK_ID } from '../core/model';
import { normalizeReviewOverrides } from '../core/settings';
import { splitTags } from '../core/tags';
import { recordMemoryEvent } from '../sync/memory-ops';
import type { Repository } from './database';
import { importAsset } from './import-vault';

type Row = Record<string, any>;

export interface AnkiPackageImportReport {
  sourceKey: string;
  cards: number;
  skippedCards: number;
  decks: number;
  history: number;
  media: number;
  missingMedia: string[];
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function maybeDecompressZstd(buf: Buffer): Buffer {
  if (buf.length >= 4 && buf.subarray(0, 4).equals(ZSTD_MAGIC)) {
    return Buffer.from(zstdDecompressSync(buf));
  }
  return buf;
}

function readZipEntries(archivePath: string): Map<string, Buffer> {
  const buf = readFileSync(archivePath);
  let eocd = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw Error(t('无效的 Anki 压缩包文件。'));
  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const entries = new Map<string, Buffer>();
  let pos = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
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
    else if (method === 8) entries.set(name, inflateRawSync(raw));
  }
  return entries;
}

function parseMediaProtobuf(data: Buffer): Map<string, string> {
  const result = new Map<string, string>();
  const readVarint = (b: Buffer, off: number): [number, number] => {
    let val = 0, shift = 0, i = off;
    while (i < b.length) {
      const byte = b[i++]!;
      val += (byte & 0x7f) * (2 ** shift);
      if ((byte & 0x80) === 0) break;
      shift += 7;
    }
    return [val, i];
  };
  let pos = 0, index = 0;
  while (pos < data.length) {
    const [tag, next] = readVarint(data, pos); pos = next;
    const field = tag >>> 3, wire = tag & 7;
    if (wire === 2) {
      const [len, start] = readVarint(data, pos);
      const slice = data.subarray(start, start + len);
      pos = start + len;
      if (field === 1) {
        let ep = 0, name = '';
        while (ep < slice.length) {
          const [etag, enext] = readVarint(slice, ep); ep = enext;
          const efield = etag >>> 3, ewire = etag & 7;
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

function parseMediaIndex(raw: Buffer): Map<string, string> {
  const data = maybeDecompressZstd(raw);
  const text = data.toString('utf8').trim();
  if (text.startsWith('{')) {
    const obj = JSON.parse(text) as Record<string, string>;
    const map = new Map<string, string>();
    for (const [key, name] of Object.entries(obj)) {
      if (typeof name === 'string' && name) map.set(name, key);
    }
    return map;
  }
  return parseMediaProtobuf(data);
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

function htmlToMarkdown(html: string, registerMedia: (name: string) => string): string {
  if (!html) return '';
  let text = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/\[sound:([^\]]+)\]/gi, (_, name: string) => registerMedia(name.trim()))
    .replace(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi, (_, a, b, c) => {
      const src = (a || b || c || '').trim();
      if (!src || /^(https?:|data:)/i.test(src)) return src ? `![](${src})` : '';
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
  text = decodeHtmlEntities(text).replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

function renderClozeSide(source: string, ord: number, reveal: boolean): string {
  const target = ord + 1;
  return source.replace(/\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g, (_, num: string, body: string, hint?: string) => {
    if (Number(num) !== target) return body;
    if (reveal) return `**${body}**`;
    return hint ? `[${hint}]` : '[...]';
  });
}

function renderTemplate(template: string, fields: Map<string, string>, frontSide = ''): string {
  let out = template.replace(/\{\{FrontSide\}\}/g, frontSide);
  for (let pass = 0; pass < 3; pass += 1) {
    out = out.replace(/\{\{([#^])([^}]+)\}\}([\s\S]*?)\{\{\/\2\}\}/g, (_, op: string, rawName: string, inner: string) => {
      const val = (fields.get(rawName.trim()) ?? '').trim();
      return (op === '#' ? Boolean(val) : !val) ? inner : '';
    });
  }
  out = out.replace(/\{\{(?:[^}:]+:)?([^}]+)\}\}/g, (_, rawName: string) => {
    const name = rawName.trim();
    if (name === 'Tags' || name === 'Deck' || name === 'Subdeck' || name === 'Type') return '';
    return fields.get(name) ?? '';
  });
  return out;
}

function titleFromText(text: string, fallback: string): string {
  const plain = text
    .replace(/!\[\[asset:[a-f0-9]{64}(?:\|[^\]]*)?\]\]/g, '')
    .replace(/[*_\x60#>-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (plain || fallback).slice(0, 60);
}

function isAnkiDefaultDeck(deckId: string, name: string): boolean {
  return deckId === '1' || name === 'Default' || name === '默认';
}

interface ParsedDeck { id: string; name: string; conf: string; desiredRetention?: number }
interface ParsedModel {
  id: string;
  isCloze: boolean;
  fields: string[];
  templates: Array<{ qfmt: string; afmt: string }>;
}

function readAnkiCollectionMeta(ankiDb: DatabaseSync): {
  crt: number;
  decks: ParsedDeck[];
  deckConfigs: Map<string, Row>;
  models: Map<string, ParsedModel>;
} {
  const col = ankiDb.prepare('SELECT crt, decks, dconf, models FROM col LIMIT 1').get() as Row | undefined;
  if (!col) throw Error(t('Anki 数据库缺少 col 表。'));
  const crt = Number(col.crt || 0);
  const deckMap = new Map<string, ParsedDeck>();
  const rawDecks = JSON.parse(String(col.decks || '{}')) as Record<string, Row>;
  for (const [key, d] of Object.entries(rawDecks)) {
    const id = String(d.id ?? key);
    deckMap.set(id, { id, name: String(d.name || 'Default'), conf: String(d.conf ?? '1'), desiredRetention: d.desiredRetention });
  }
  const hasDecksTable = ankiDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='decks'").get();
  if (hasDecksTable) {
    for (const row of ankiDb.prepare('SELECT id, name FROM decks').all() as Row[]) {
      const id = String(row.id);
      const name = String(row.name || 'Default').replace(/\x1f/g, '::');
      if (!deckMap.has(id)) deckMap.set(id, { id, name, conf: '1' });
      else deckMap.get(id)!.name = name;
    }
  }
  const deckConfigs = new Map<string, Row>();
  const rawDconf = JSON.parse(String(col.dconf || '{}')) as Record<string, Row>;
  for (const [key, cfg] of Object.entries(rawDconf)) deckConfigs.set(String(cfg.id ?? key), cfg);

  const models = new Map<string, ParsedModel>();
  const rawModels = JSON.parse(String(col.models || '{}')) as Record<string, Row>;
  for (const [key, m] of Object.entries(rawModels)) {
    const id = String(m.id ?? key);
    models.set(id, {
      id,
      isCloze: Number(m.type) === 1,
      fields: Array.isArray(m.flds) ? m.flds.map((f: Row) => String(f.name || '')) : [],
      templates: Array.isArray(m.tmpls) ? m.tmpls.map((tp: Row) => ({ qfmt: String(tp.qfmt || ''), afmt: String(tp.afmt || '') })) : [],
    });
  }
  const hasNotetypes = ankiDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='notetypes'").get();
  if (hasNotetypes && !models.size) {
    const fieldRows = ankiDb.prepare('SELECT ntid, ord, name FROM fields ORDER BY ntid, ord').all() as Row[];
    const tmplRows = ankiDb.prepare('SELECT ntid, ord, name FROM templates ORDER BY ntid, ord').all() as Row[];
    const fieldsByModel = new Map<string, string[]>();
    for (const f of fieldRows) {
      const k = String(f.ntid);
      const arr = fieldsByModel.get(k) || [];
      arr.push(String(f.name || ''));
      fieldsByModel.set(k, arr);
    }
    for (const nt of ankiDb.prepare('SELECT id, name FROM notetypes').all() as Row[]) {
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
  return { crt, decks: [...deckMap.values()], deckConfigs, models };
}

export function importAnkiSource(repository: Repository, sourcePath: string): AnkiPackageImportReport {
  const realSource = realpathSync(sourcePath);
  const stat = statSync(realSource);
  const tempRoot = mkdtempSync(join(tmpdir(), 'kasaneri-anki-'));
  const copiedFiles = new Set<string>();

  try {
    let sqlitePath = '';
    let mediaResolver: (name: string) => string | null;
    let sourceLabel = basename(realSource);

    if (stat.isFile()) {
      const entries = readZipEntries(realSource);
      const dbEntry = entries.get('collection.anki21b')
        ? maybeDecompressZstd(entries.get('collection.anki21b')!)
        : entries.get('collection.anki21') ?? entries.get('collection.anki2');
      if (!dbEntry) throw Error(t('Anki 压缩包中找不到 collection.anki2 / anki21 数据库。'));
      sqlitePath = join(tempRoot, 'collection.anki2');
      writeFileSync(sqlitePath, dbEntry);

      const mediaIndex = entries.get('media') ? parseMediaIndex(entries.get('media')!) : new Map<string, string>();
      const extractedMedia = new Map<string, string>();
      mediaResolver = (name: string) => {
        if (extractedMedia.has(name)) return extractedMedia.get(name)!;
        const zipKey = mediaIndex.get(name);
        if (!zipKey) return null;
        const rawMedia = entries.get(zipKey);
        if (!rawMedia) return null;
        const safeName = basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || `media_${zipKey}`;
        const outFile = join(tempRoot, `${zipKey}_${safeName}`);
        writeFileSync(outFile, maybeDecompressZstd(rawMedia));
        extractedMedia.set(name, outFile);
        return outFile;
      };
    } else {
      const candidates = ['collection.anki21', 'collection.anki2'].map(f => join(realSource, f));
      sqlitePath = candidates.find(existsSync) || '';
      if (!sqlitePath) throw Error(t('所选目录中找不到 collection.anki2 数据库。'));
      const mediaDir = join(realSource, 'collection.media');
      const hasMediaDir = existsSync(mediaDir);
      const realMediaDir = hasMediaDir ? realpathSync(mediaDir) : '';
      mediaResolver = (name: string) => {
        if (!hasMediaDir) return null;
        let decoded = name;
        try { decoded = decodeURIComponent(name); } catch {}
        const candidate = resolve(realMediaDir, decoded);
        const rel = relative(realMediaDir, candidate);
        if (isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) return null;
        return existsSync(candidate) ? realpathSync(candidate) : null;
      };
    }

    const ankiDb = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const meta = readAnkiCollectionMeta(ankiDb);
      const sourceKey = `anki-pkg:${meta.crt}:${createHash('sha256').update(sourceLabel).digest('hex').slice(0, 12)}`;
      const notesRows = ankiDb.prepare('SELECT id, mid, tags, flds FROM notes').all() as Row[];
      const notesById = new Map(notesRows.map(n => [String(n.id), n]));
      const cardsRows = ankiDb.prepare('SELECT id, nid, did, odid, ord, mod, type, queue, due, odue, ivl, factor, reps, lapses, left, data FROM cards ORDER BY id').all() as Row[];
      const hasRevlog = Boolean(ankiDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='revlog'").get());
      const revRows = hasRevlog
        ? ankiDb.prepare('SELECT id, cid, ease, ivl, lastIvl, factor, time, type FROM revlog ORDER BY id').all() as Row[]
        : [];

      const lastReview = new Map<string, number>();
      for (const r of revRows) {
        if (Number(r.ease) >= 1 && Number(r.ease) <= 4 && Number(r.type) !== 4) {
          lastReview.set(String(r.cid), Number(r.id));
        }
      }

      const now = Date.now();
      const dayStart = Math.floor(now / 86400000) * 86400000;
      const todayOffset = Math.max(0, Math.floor((now / 1000 - meta.crt) / 86400));
      const report: AnkiPackageImportReport = {
        sourceKey, cards: 0, skippedCards: 0, decks: 0, history: 0, media: 0, missingMedia: [],
      };

      const mediaCache = new Map<string, string>();
      const missingSet = new Set<string>();
      const registerMedia = (rawName: string): string => {
        const name = rawName.trim();
        if (!name) return '';
        const cached = mediaCache.get(name);
        if (cached) return `![[asset:${cached}]]`;
        const resolved = mediaResolver(name);
        if (!resolved) {
          missingSet.add(name);
          return t('[缺失附件：{0}]', name);
        }
        const asset = importAsset(repository, resolved, copiedFiles);
        mediaCache.set(name, asset.id);
        return `![[asset:${asset.id}]]`;
      };

      repository.transaction(() => {
        const defaultFolderId = repository.ensureDefaultFolder();
        repository.query('INSERT OR IGNORE INTO anki_sources(source_key,imported_at,details) VALUES(?,?,?)')
          .run(sourceKey, now, JSON.stringify({ report }));
        const existing = new Map(
          repository.query('SELECT external_id, node_id FROM external_links WHERE system=?').all(sourceKey)
            .map(row => [String(row.external_id), String(row.node_id)]),
        );
        const deckNameToId = new Map<string, string>();
        const ankiDeckToReviewDeck = new Map<string, string>();
        const sourceTag = createHash('sha256').update(sourceKey).digest('hex').slice(0, 8);
        const orderedDecks = meta.decks.slice().sort(
          (a, b) => a.name.split('::').length - b.name.split('::').length || a.name.localeCompare(b.name),
        );
        let deckPos = Number(repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM review_decks').get()!.p) + 1;

        const ensureDeckPath = (fullName: string, ankiId?: string, confId = '1', desiredRetention?: number): string => {
          const parts = fullName.split('::').map(p => p.trim()).filter(Boolean);
          if (!parts.length || (parts.length === 1 && isAnkiDefaultDeck(ankiId || '', parts[0]!))) {
            return DEFAULT_REVIEW_DECK_ID;
          }
          let parentReviewId: string | null = null;
          let builtPath = '';
          for (let i = 0; i < parts.length; i += 1) {
            const segment = parts[i]!;
            builtPath = builtPath ? `${builtPath}::${segment}` : segment;
            if (i === 0 && isAnkiDefaultDeck(parts.length === 1 ? (ankiId || '') : '', segment)) {
              parentReviewId = DEFAULT_REVIEW_DECK_ID;
              deckNameToId.set(builtPath, DEFAULT_REVIEW_DECK_ID);
              continue;
            }
            const known = deckNameToId.get(builtPath);
            if (known) { parentReviewId = known; continue; }
            const existingRow = repository.query(
              'SELECT id FROM review_decks WHERE parent_id IS ? AND title=? AND deleted_at IS NULL LIMIT 1',
            ).get(parentReviewId, segment) as { id?: string } | undefined;
            if (existingRow?.id) {
              parentReviewId = String(existingRow.id);
              deckNameToId.set(builtPath, parentReviewId);
              continue;
            }
            const reviewId = `review-deck:anki:${sourceTag}:${createHash('sha256').update(builtPath).digest('hex').slice(0, 12)}`;
            const pos = deckPos++;
            repository.query(
              'INSERT OR IGNORE INTO review_decks(id,parent_id,title,position,created_at,updated_at) VALUES(?,?,?,?,?,?)',
            ).run(reviewId, parentReviewId, segment, pos, now, now);
            recordMemoryEvent(repository, {
              scope: 'review_deck', a: reviewId, b: '__container__', state: 'on',
              payload: { title: segment, parentId: parentReviewId, position: pos },
            }, now);
            const cfg = meta.deckConfigs.get(confId) || meta.deckConfigs.get('1');
            if (cfg && i === parts.length - 1) {
              const learning = Array.isArray(cfg.new?.delays) ? cfg.new.delays : [];
              const relearning = Array.isArray(cfg.lapse?.delays) ? cfg.lapse.delays : [];
              const effective = normalizeReviewOverrides({
                desiredRetention: Number(Number(desiredRetention ?? cfg.desiredRetention ?? 0.9).toFixed(4)),
                maximumInterval: Number(cfg.rev?.maxIvl) || 36500,
                enableShortTerm: false,
                leechThreshold: cfg.lapse?.leechFails ?? 8,
                leechAction: cfg.lapse?.leechAction === 1 ? 'tag' : 'suspend',
                fsrsVersion: 'FSRS-6',
                fsrsWeights: cfg.fsrsParams6?.length ? cfg.fsrsParams6 : cfg.fsrsParams5 || [],
                learningSteps: learning.map((m: number) => `${m}m`),
                relearningSteps: relearning.map((m: number) => `${m}m`),
              });
              repository.query('INSERT OR REPLACE INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)')
                .run(reviewId, JSON.stringify(effective), now);
            }
            deckNameToId.set(builtPath, reviewId);
            parentReviewId = reviewId;
            report.decks += 1;
          }
          return parentReviewId ?? DEFAULT_REVIEW_DECK_ID;
        };

        for (const deck of orderedDecks) {
          const mapped = isAnkiDefaultDeck(deck.id, deck.name)
            ? DEFAULT_REVIEW_DECK_ID
            : ensureDeckPath(deck.name, deck.id, deck.conf, deck.desiredRetention);
          ankiDeckToReviewDeck.set(deck.id, mapped);
        }

        let nodePos = Number(repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM nodes WHERE folder_id=?').get(defaultFolderId)!.p) + 1;
        const insertNode = repository.query(`INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,anchor,position,metadata,created_at,updated_at,folder_id,priority,study_ready,push_ready)
          VALUES(?,?,NULL,'cloze',?,?,?,NULL,?,?,?,?,?,NULL,?,0)`);
        const insertLink = repository.query('INSERT OR IGNORE INTO external_links(node_id,system,external_id,details) VALUES(?,?,?,?)');
        const insertTag = repository.query('INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)');
        const cardIdMap = new Map<string, string>();

        for (const c of cardsRows) {
          const cid = String(c.id);
          const existingNodeId = existing.get(`card:${cid}`);
          if (existingNodeId) {
            cardIdMap.set(cid, existingNodeId);
            report.skippedCards += 1;
            const note = repository.getNode(existingNodeId);
            if (note && note.kind !== 'folder') {
              const repair = (text: string) => text.replace(/\[缺失附件：([^\]\r\n]+)\]/g, (marker, name: string) => {
                const rep = registerMedia(name);
                return rep.startsWith('![[asset:') ? rep : marker;
              });
              const content = repair(note.content), answer = repair(note.answer);
              if (content !== note.content || answer !== note.answer) {
                repository.save({ id: existingNodeId, revision: note.revision, content, answer });
              }
            }
            continue;
          }

          const noteRow = notesById.get(String(c.nid));
          if (!noteRow) continue;
          const model = meta.models.get(String(noteRow.mid));
          const rawFields = String(noteRow.flds || '').split('\x1f');
          const fieldMap = new Map<string, string>();
          if (model) {
            model.fields.forEach((fname, idx) => fieldMap.set(fname, rawFields[idx] ?? ''));
          }

          let rawQ = '', rawA = '';
          const ord = Number(c.ord || 0);
          if (model?.isCloze) {
            const base = rawFields[0] || '';
            const extra = rawFields.slice(1).filter(Boolean).join('\n\n');
            rawQ = renderClozeSide(base, ord, false);
            rawA = renderClozeSide(base, ord, true) + (extra ? `\n\n${extra}` : '');
          } else if (model?.templates[ord]?.qfmt) {
            rawQ = renderTemplate(model.templates[ord]!.qfmt, fieldMap);
            rawA = model.templates[ord]!.afmt
              ? renderTemplate(model.templates[ord]!.afmt, fieldMap, rawQ)
              : rawFields.slice(1).join('\n\n');
          } else {
            rawQ = rawFields[0] || '';
            rawA = rawFields.slice(1).filter(Boolean).join('\n\n');
          }

          const content = htmlToMarkdown(rawQ, registerMedia);
          let answer = htmlToMarkdown(rawA, registerMedia);
          if (answer.startsWith(content) && answer.length > content.length) {
            const trimmed = answer.slice(content.length).replace(/^[\s\-—]+/, '').trim();
            if (trimmed) answer = trimmed;
          }

          const nodeId = `821${sourceTag}${cid}`;
          cardIdMap.set(cid, nodeId);
          const title = titleFromText(content || answer, t('未命名检测卡'));
          const createdIso = new Date(Number(c.id) > 1e11 ? Number(c.id) : now).toISOString();
          const updatedIso = new Date(Number(c.mod) > 1e8 ? Number(c.mod) * 1000 : now).toISOString();
          const studyReady = content.trim() && answer.trim() ? 1 : 0;

          insertNode.run(
            nodeId, defaultFolderId, title, content, answer, nodePos++,
            JSON.stringify({ anki: { sourceKey, cardId: cid, noteId: String(c.nid), ord } }),
            createdIso, updatedIso, defaultFolderId, studyReady,
          );

          const deckKey = String(c.odid || c.did);
          const reviewDeckId = ankiDeckToReviewDeck.get(deckKey) ?? DEFAULT_REVIEW_DECK_ID;
          const stage = Math.max(0, Math.min(3, Number(c.type || 0)));
          const dueNum = Number(c.odid ? c.odue : c.due);
          const dueAt = stage === 0
            ? now
            : stage === 2 || Number(c.queue) === 3 || dueNum < 1_000_000_000
              ? dayStart + (dueNum - todayOffset) * 86400000
              : dueNum * 1000;

          let cdata: Row = {};
          try { cdata = JSON.parse(String(c.data || '{}')); } catch {}
          const ivl = Math.max(0, Number(c.ivl || 0));
          const factor = Number(c.factor || 2500);
          const stability = Number(cdata.s) > 0 ? Number(cdata.s) : stage === 0 ? 0 : Math.max(1, ivl || 1);
          const difficulty = Number(cdata.d) > 0
            ? Number(cdata.d)
            : stage === 0 ? 0 : Math.max(1, Math.min(10, Number((11 - (factor - 1300) / 200).toFixed(2))));
          const lastAt = stage === 0
            ? null
            : Number(cdata.lrt) * 1000 || lastReview.get(cid) || Math.min(now, dueAt - ivl * 86400000);

          const state = {
            cardId: nodeId,
            stability,
            difficulty,
            state: stage,
            scheduleStatus: stage === 0 ? 'new' : stage === 2 ? 'review' : 'learning',
            dueAt: new Date(dueAt).toISOString(),
            lastReviewAt: lastAt ? new Date(lastAt).toISOString() : null,
            reps: Number(c.reps || 0),
            lapses: Number(c.lapses || 0),
            scheduledDays: ivl,
            learningStep: 0,
          };

          repository.query(
            `INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,updated_at,stage,review_deck_id)
             VALUES(?,'fsrs','ts-fsrs/6.0.0:FSRS-6',?,?,?,0,?,?,?)`,
          ).run(nodeId, JSON.stringify(state), dueAt, Number(c.queue) === -1 ? 0 : 1, now, stage, reviewDeckId);

          if (reviewDeckId !== DEFAULT_REVIEW_DECK_ID) {
            recordMemoryEvent(repository, {
              scope: 'review_deck_card', a: nodeId, b: '__membership__', state: 'on',
              payload: { containerId: reviewDeckId },
            }, now);
          }

          repository.query('INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) VALUES(?,?,0)').run(nodeId, now);

          for (const tag of splitTags(String(noteRow.tags || ''))) {
            insertTag.run(nodeId, tag);
          }
          insertLink.run(nodeId, sourceKey, `card:${cid}`, JSON.stringify({ noteId: String(c.nid), cardId: cid, ord }));
          report.cards += 1;
        }

        const rawLog = repository.query(
          `INSERT INTO anki_review_log(source_key,review_id,card_id,node_id,reviewed_at,raw)
           VALUES(?,?,?,?,?,?) ON CONFLICT(source_key,review_id) DO UPDATE SET node_id=COALESCE(anki_review_log.node_id,excluded.node_id)`,
        );
        const insertLog = repository.query(
          'INSERT OR IGNORE INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,?,?,?,?)',
        );
        for (const r of revRows) {
          const cid = String(r.cid);
          const nodeId = cardIdMap.get(cid) || existing.get(`card:${cid}`) || null;
          rawLog.run(sourceKey, String(r.id), cid, nodeId, Number(r.id), JSON.stringify(r));
          if (nodeId && Number(r.ease) >= 1 && Number(r.ease) <= 4) {
            const eventId = `anki:${createHash('sha256').update(`${sourceKey}:${r.id}`).digest('hex')}`;
            if (insertLog.run(eventId, nodeId, Number(r.id), Number(r.ease), 'anki:historical', 'null', 'null', JSON.stringify({ sourceKey, anki: r })).changes) {
              report.history += 1;
            }
          }
        }

        repository.query('UPDATE anki_sources SET imported_at=?,details=? WHERE source_key=?')
          .run(now, JSON.stringify({ report }), sourceKey);
        repository.setSetting('studySeededV3', true);
      });

      report.media = mediaCache.size;
      report.missingMedia = [...missingSet];
      return report;
    } finally {
      ankiDb.close();
    }
  } catch (error) {
    if (copiedFiles.size) {
      try {
        repository.transaction(() => {
          const registered = repository.query('SELECT 1 FROM assets WHERE relative_path=?');
          for (const rel of copiedFiles) {
            if (registered.get(rel)) continue;
            try { rmSync(join(repository.dataDir, 'assets', rel), { force: true }); } catch {}
          }
        });
      } catch {}
    }
    throw error;
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
