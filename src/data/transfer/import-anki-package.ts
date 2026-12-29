import { importCardIds } from '../card-ids';
/** 直接导入 Anki 压缩包（.apkg/.colpkg）或本地配置目录至复习区。 */
import type { Repository } from '../database';
import { bindAnkiPackage } from './anki-import-target';
import { rollbackCopiedAssets } from './import-vault';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { offsetStudyDayStart } from '../../core/study-day';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import { splitTags } from '../../core/tags';
import { uniqueName } from '../repositories';
import { buildImportedAnkiCardState, isAnkiRating } from './import-anki-revlog';
import {
  htmlToMarkdown,
  isAnkiDefaultDeck,
  maybeDecompressZstd,
  parseMediaIndex,
  readAnkiCollectionMeta,
  readZipEntries,
  renderClozeSide,
  renderTemplate,
  titleFromText,
} from './import-anki-archive';

import type { SQLOutputValue } from 'node:sqlite';
type Row = Record<string, SQLOutputValue>;

export interface AnkiPackageImportReport {
  sourceKey: string;
  cards: number;
  skippedCards: number;
  decks: number;
  history: number;
  media: number;
  missingMedia: string[];
}

type CheckImport = (committing?: boolean) => void;

function decodeMediaName(name: string) {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

// 集合的按日到期值从创建日算起。保留源日期，再按目标库本地换日点还原。
function collectionStart(crt: number, offset: number | undefined, hour: number) {
  // 先按来源偏移还原建库日，再将该日映射到目标库的 UTC 日切。
  const sourceDay = new Date(crt * 1000 - (offset ?? 0) * 60000);
  return sourceDay.setUTCHours(hour, 0, 0, 0);
}

export function importPackageSource(
  repository: Repository,
  sourcePath: string,
  adoptParameters?: boolean,
  check?: CheckImport,
): AnkiPackageImportReport {
  return importAnkiSource(bindAnkiPackage(repository), sourcePath, adoptParameters, check);
}

export function importAnkiSource(
  repository: ReturnType<typeof bindAnkiPackage>,
  sourcePath: string,
  adoptParameters?: boolean,
  check?: CheckImport,
): AnkiPackageImportReport {
  check?.();
  const realSource = realpathSync(sourcePath);
  const stat = statSync(realSource);
  const tempRoot = mkdtempSync(join(tmpdir(), 'kasaneri-anki-'));
  const copiedFiles = new Set<string>();

  try {
    let sqlitePath = '';
    let mediaResolver: (name: string) => string | null;
    let mediaName = (name: string) => name;
    const sourceLabel = basename(realSource);

    if (stat.isFile()) {
      const entries = readZipEntries(realSource, check);
      const dbEntry = entries.get('collection.anki21b')
        ? maybeDecompressZstd(entries.get('collection.anki21b')!, check)
        : (entries.get('collection.anki21') ?? entries.get('collection.anki2'));
      if (!dbEntry) throw Error(t('Anki 压缩包中找不到 collection.anki2 / anki21 数据库。'));
      sqlitePath = join(tempRoot, 'collection.anki2');
      writeFileSync(sqlitePath, dbEntry);

      const mediaIndex = entries.get('media')
        ? parseMediaIndex(entries.get('media')!, check)
        : new Map<string, string>();
      // 原名优先，避免把文件名中的字面百分号误解为编码；仅在未命中时解码一次。
      mediaName = name => {
        if (mediaIndex.has(name)) return name;
        const decoded = decodeMediaName(name);
        return mediaIndex.has(decoded) ? decoded : name;
      };
      const extractedMedia = new Map<string, string>();
      mediaResolver = (name: string) => {
        if (extractedMedia.has(name)) return extractedMedia.get(name)!;
        const zipKey = mediaIndex.get(name);
        if (!zipKey) return null;
        const rawMedia = entries.get(zipKey);
        if (!rawMedia) return null;
        check?.();
        const safeName = basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || `media_${zipKey}`;
        const outFile = join(tempRoot, `${zipKey}_${safeName}`);
        writeFileSync(outFile, maybeDecompressZstd(rawMedia, check));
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
        const decoded = decodeMediaName(name);
        const candidate = resolve(realMediaDir, decoded);
        const rel = relative(realMediaDir, candidate);
        if (isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) return null;
        return existsSync(candidate) ? realpathSync(candidate) : null;
      };
    }

    const ankiDb = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      check?.();
      const meta = readAnkiCollectionMeta(ankiDb, check);
      const sourceKey = `anki-pkg:${meta.crt}:${createHash('sha256').update(sourceLabel).digest('hex').slice(0, 12)}:${randomBytes(6).toString('hex')}`;
      const findNote = ankiDb.prepare('SELECT id, mid, tags, flds FROM notes WHERE id = ?');
      const cardsQuery = ankiDb.prepare(
        'SELECT id, nid, did, odid, ord, mod, type, queue, due, odue, ivl, factor, reps, lapses, left, data FROM cards ORDER BY id',
      );
      const hasRevlog = Boolean(
        ankiDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='revlog'").get(),
      );
      const lastReview = new Map<string, number>();
      if (hasRevlog) {
        for (const r of ankiDb
          .prepare('SELECT id, cid, ease, factor, type FROM revlog ORDER BY id')
          .iterate() as Iterable<Row>) {
          check?.();
          if (isAnkiRating(r)) {
            lastReview.set(String(r.cid), Number(r.id));
          }
        }
      }

      const now = Date.now();
      const hour = repository.dayStartHour();
      const start = collectionStart(meta.crt, meta.creationOffset, hour);
      const configs = new Map(meta.decks.map(deck => [deck.id, meta.deckConfigs.get(deck.conf)]));
      const report: AnkiPackageImportReport = {
        sourceKey,
        cards: 0,
        skippedCards: 0,
        decks: 0,
        history: 0,
        media: 0,
        missingMedia: [],
      };

      const mediaCache = new Map<string, string>();
      const missingSet = new Set<string>();
      const registerMedia = (rawName: string): string => {
        const name = mediaName(rawName.trim());
        if (!name) return '';
        const cached = mediaCache.get(name);
        if (cached) return `![[asset:${cached}]]`;
        const resolved = mediaResolver(name);
        if (!resolved) {
          missingSet.add(name);
          return t('[缺失附件：{0}]', name);
        }
        check?.();
        const assetId = repository.media(resolved, copiedFiles);
        mediaCache.set(name, assetId);
        return `![[asset:${assetId}]]`;
      };

      repository.transaction(() => {
        check?.();
        const defaultFolderId = repository.ensureDefaultFolder();
        repository.addSource().run(sourceKey, now, JSON.stringify({ report }));
        const deckNameToId = new Map<string, string>();
        const ankiDeckToReviewDeck = new Map<string, string>();
        const sourceTag = createHash('sha256').update(sourceKey).digest('hex').slice(0, 8);
        const orderedDecks = meta.decks
          .slice()
          .sort((a, b) => a.name.split('::').length - b.name.split('::').length || a.name.localeCompare(b.name));
        let deckPos = Number(repository.lastDeck().get()!.p) + 1;

        const createdDecks = new Set<string>();
        const ensureDeckPath = (fullName: string, ankiId?: string): string => {
          const parts = fullName
            .split('::')
            .map(p => p.trim())
            .filter(Boolean);
          if (!parts.length || (parts.length === 1 && isAnkiDefaultDeck(ankiId || '', parts[0]!))) {
            return DEFAULT_REVIEW_DECK_ID;
          }
          let parentReviewId: string | null = null;
          let builtPath = '';
          for (let i = 0; i < parts.length; i += 1) {
            const segment = parts[i]!;
            builtPath = builtPath ? `${builtPath}::${segment}` : segment;
            if (i === 0 && isAnkiDefaultDeck(parts.length === 1 ? ankiId || '' : '', segment)) {
              parentReviewId = DEFAULT_REVIEW_DECK_ID;
              deckNameToId.set(builtPath, DEFAULT_REVIEW_DECK_ID);
              continue;
            }
            const known = deckNameToId.get(builtPath);
            if (known) {
              parentReviewId = known;
              continue;
            }
            const reviewId = `review-deck:anki:${sourceTag}:${createHash('sha256').update(builtPath).digest('hex').slice(0, 12)}`;
            const pos = deckPos++;
            const title = uniqueName(
              segment,
              repository.deckTitles(parentReviewId).map(row => String(row.title)),
            );
            repository.addDeck().run(reviewId, parentReviewId, title, pos, now, now);
            repository.record(
              {
                scope: 'review_deck',
                a: reviewId,
                b: '__container__',
                state: 'on',
                payload: { title, parentId: parentReviewId, position: pos },
              },
              now,
            );
            if (i === parts.length - 1) createdDecks.add(reviewId);
            deckNameToId.set(builtPath, reviewId);
            parentReviewId = reviewId;
            report.decks += 1;
          }
          return parentReviewId ?? DEFAULT_REVIEW_DECK_ID;
        };

        for (const deck of orderedDecks) {
          check?.();
          const mapped = isAnkiDefaultDeck(deck.id, deck.name)
            ? DEFAULT_REVIEW_DECK_ID
            : ensureDeckPath(deck.name, deck.id);
          const config = meta.deckConfigs.get(deck.conf);
          if (adoptParameters === true) {
            repository.parameters(mapped, config, deck.desiredRetention, now);
          } else if (adoptParameters === undefined && createdDecks.has(mapped)) {
            const legacy = config ?? meta.deckConfigs.get('1');
            if (legacy) repository.parameters(mapped, legacy, deck.desiredRetention, now, true);
          }
          ankiDeckToReviewDeck.set(deck.id, mapped);
        }

        let nodePos = Number(repository.lastPosition().get(defaultFolderId)!.p) + 1;
        const insertNode = repository.addNode();
        const insertLink = repository.addLink();
        const insertTag = repository.addTag();
        const nextCardId = importCardIds();
        const cardIdMap = new Map<string, string>();

        let cachedNoteId: string | null = null;
        let cachedNoteRow: Row | undefined;
        for (const c of cardsQuery.iterate() as Iterable<Row>) {
          check?.();
          const cid = String(c.id);
          const nidKey = String(c.nid);
          if (nidKey !== cachedNoteId) {
            cachedNoteId = nidKey;
            cachedNoteRow = findNote.get(c.nid) as Row | undefined;
          }
          const noteRow = cachedNoteRow;
          if (!noteRow) continue;
          const model = meta.models.get(String(noteRow.mid));
          const rawFields = String(noteRow.flds || '').split('\x1f');
          const fieldMap = new Map<string, string>();
          if (model) {
            model.fields.forEach((fname, idx) => fieldMap.set(fname, rawFields[idx] ?? ''));
          }

          let rawQ = '',
            rawA = '';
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
            const trimmed = answer
              .slice(content.length)
              .replace(/^[\s\-—]+/, '')
              .trim();
            if (trimmed) answer = trimmed;
          }

          const nodeId = nextCardId();
          cardIdMap.set(cid, nodeId);
          const title =
            titleFromText(content || answer, '') ||
            (repository.ascendingTodoPriority ? repository.blankTitle() : t('未命名检测卡'));
          const createdIso = new Date(Number(c.id) > 1e11 ? Number(c.id) : now).toISOString();
          const updatedIso = new Date(Number(c.mod) > 1e8 ? Number(c.mod) * 1000 : now).toISOString();

          // 方案 A：待办区统一归入「默认」文件夹且不开启待办推送，避免污染待办树
          insertNode.run(
            nodeId,
            defaultFolderId,
            title,
            content,
            answer,
            nodePos++,
            JSON.stringify({ anki: { sourceKey, cardId: cid, noteId: String(c.nid), ord } }),
            createdIso,
            updatedIso,
            defaultFolderId,
            1,
          );
          repository.index(nodeId);

          const deckKey = String(c.odid || c.did);
          const reviewDeckId = ankiDeckToReviewDeck.get(deckKey) ?? DEFAULT_REVIEW_DECK_ID;
          const stage = Math.max(0, Math.min(3, Number(c.type || 0)));
          const dueNum = Number(c.odid ? c.odue : c.due);
          const byDay = stage === 2 || Number(c.queue) === 3 || dueNum < 1_000_000_000;
          const dueAt = stage === 0 ? now : byDay ? offsetStudyDayStart(start, hour, dueNum) : dueNum * 1000;
          const state = buildImportedAnkiCardState(
            nodeId,
            c,
            stage,
            dueAt,
            now,
            lastReview.get(cid) ?? null,
            configs.get(deckKey),
          );
          repository
            .addReview()
            .run(
              nodeId,
              JSON.stringify(state),
              dueAt,
              Number(c.queue) === -1 ? 0 : 1,
              now,
              stage,
              reviewDeckId,
              state.learningStep,
              Number(byDay && (stage === 1 || stage === 3)),
            );

          if (reviewDeckId !== DEFAULT_REVIEW_DECK_ID) {
            repository.record(
              {
                scope: 'review_deck_card',
                a: nodeId,
                b: '__membership__',
                state: 'on',
                payload: { containerId: reviewDeckId },
              },
              now,
            );
          }

          // 待办推送默认关闭（enabled = 0）
          repository.addReading().run(nodeId, now);

          for (const tag of splitTags(String(noteRow.tags || ''))) {
            insertTag.run(nodeId, tag);
          }
          insertLink.run(nodeId, sourceKey, `card:${cid}`, JSON.stringify({ noteId: String(c.nid), cardId: cid, ord }));
          report.cards += 1;
        }

        const revStream: Iterable<Row> = hasRevlog
          ? (ankiDb
              .prepare('SELECT id, cid, ease, ivl, lastIvl, factor, time, type FROM revlog ORDER BY id')
              .iterate() as Iterable<Row>)
          : [];
        const checkedRevStream: Iterable<Row> = {
          *[Symbol.iterator]() {
            for (const row of revStream) {
              check?.();
              yield row;
            }
          },
        };
        report.history += repository.history(sourceKey, checkedRevStream, cardIdMap, new Map<string, string>());

        report.media = mediaCache.size;
        report.missingMedia = [...missingSet];
        repository.updateSource().run(now, JSON.stringify({ report }), sourceKey);
        repository.markSeeded();
        check?.(true);
      });

      return report;
    } finally {
      ankiDb.close();
    }
  } catch (error) {
    rollbackCopiedAssets(repository, copiedFiles, error);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
