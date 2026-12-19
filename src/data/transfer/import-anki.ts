/** 导入 Anki 卡片、牌组参数、媒体和复习历史。 */
import { t } from '../../core/i18n';
import { createTitleAllocator } from '../../core/card';
import { readFileSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import type { Repository } from '../database';
import { bindAnkiExport } from './anki-import-target';
import { createHash } from 'node:crypto';
import { isAnkiRating } from './import-anki-revlog';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import type { SQLOutputValue } from 'node:sqlite';

type Row = Record<string, SQLOutputValue>;
export interface AnkiImportReport {
  sourceKey: string;
  cards: number;
  decks: number;
  history: number;
  linkedHistory: number;
  unlinkedHistory: number;
  media: number;
  missingMedia: string[];
  reconstructedMemoryStates: number;
  skipped: boolean;
}

export function importExportDirectory(
  repository: Repository,
  bundle: string,
  mediaRoot: string,
  incremental = false,
  adoptParameters?: boolean,
): AnkiImportReport {
  return importAnkiExport(bindAnkiExport(repository), bundle, mediaRoot, incremental, adoptParameters);
}

export function importAnkiExport(
  repository: ReturnType<typeof bindAnkiExport>,
  bundle: string,
  mediaRoot: string,
  incremental = false,
  adoptParameters?: boolean,
): AnkiImportReport {
  const objects = JSON.parse(readFileSync(join(bundle, 'objects.json'), 'utf8')),
    manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
  const sourceKey = 'anki:' + objects.collectionCreatedAt + ':' + objects.profile;
  const previous = repository.source().get(sourceKey);
  const prior = previous ? JSON.parse(String(previous.details)) : null;
  if (prior && !incremental) return { ...prior.report, skipped: true };
  const existing = new Map(
    repository
      .links()
      .all(sourceKey)
      .map(row => [String(row.external_id), String(row.node_id)]),
  );
  const cards = readFileSync(join(bundle, 'cards.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
  if (cards.length !== manifest.cards) throw Error(t('Anki 导出卡片数量不一致。'));
  const reviews = readFileSync(join(bundle, 'reviews.jsonl'), 'utf8').split('\n').filter(Boolean);
  if (reviews.length !== manifest.reviews) throw Error(t('Anki 导出历史数量不一致。'));
  const root = realpathSync(mediaRoot),
    mediaPaths = new Map<string, string>(),
    media = new Map<string, string>(),
    missingMedia: string[] = [];
  for (const name of manifest.mediaNames as string[]) {
    let decoded = name;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      // 非法百分号编码保留原文件名
    }
    const candidate = resolve(root, decoded),
      rel = relative(root, candidate);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../'))
      throw Error(t('Anki 媒体路径超出了媒体目录。'));
    if (!existsSync(candidate)) {
      missingMedia.push(name);
      continue;
    }
    const actual = realpathSync(candidate),
      actualRelative = relative(root, actual);
    if (
      isAbsolute(actualRelative) ||
      actualRelative === '..' ||
      actualRelative.startsWith('..\\') ||
      actualRelative.startsWith('../')
    )
      throw Error(t('Anki 媒体链接超出了媒体目录。'));
    mediaPaths.set(name, actual);
  }
  const rewrite = (value: string) =>
    value.replace(/!\[\[anki-media:([A-Za-z0-9_-]+)\]\]/g, (_, token: string) => {
      const name = Buffer.from(token, 'base64url').toString('utf8'),
        id = media.get(name);
      return id ? '![[asset:' + id + ']]' : t('[缺失附件：{0}]', name);
    });
  const now = Date.now(),
    iso = new Date(now).toISOString(),
    dayStart = (Number(objects.dayCutoff) - 86400) * 1000,
    today = Number(objects.today);
  const lastReview = new Map<string, number>();
  for (const line of reviews) {
    const row = JSON.parse(line);
    if (!isAnkiRating(row)) continue;
    const cid = String(row.cid);
    const at = Number(row.id);
    if (at > (lastReview.get(cid) ?? 0)) lastReview.set(cid, at);
  }
  const configs = new Map<string, Row>((objects.deckConfigs ?? []).map((c: Row) => [String(c.id), c])),
    decks: Row[] = objects.decks;
  const folderIds = new Map<string, string>(),
    deckNames = new Map<string, Row>();
  for (const deck of decks) {
    folderIds.set(String(deck.id), existing.get('deck:' + deck.id) || '810' + String(deck.id));
    deckNames.set(String(deck.name), deck);
  }
  const report: AnkiImportReport = {
    sourceKey,
    cards: cards.length,
    decks: decks.length,
    history: reviews.length,
    linkedHistory: 0,
    unlinkedHistory: 0,
    media: 0,
    missingMedia,
    reconstructedMemoryStates: manifest.reconstructedMemoryStates,
    skipped: false,
  };
  let position = Number(repository.lastPosition().get()!.p) + 1;
  const add = repository.addNode();
  const link = repository.addLink();
  const cardIds = new Map<string, string>(),
    copiedFiles = new Set<string>();
  const reviewDeckIds = new Map<string, string>();
  const reviewDeckId = (folderId: string) => 'review-deck:anki:' + folderId;
  const allocateTitle = createTitleAllocator(
    (
      repository.titles().all() as Array<{
        title: string;
      }>
    ).map(row => row.title),
  );
  try {
    repository.transaction(() => {
      for (const [name, path] of mediaPaths) media.set(name, repository.media(path, copiedFiles));
      report.media = new Set(media.values()).size;
      if (!prior) repository.addSource().run(sourceKey, now, JSON.stringify({ objects, report }));
      const ordered = decks
        .slice()
        .sort(
          (a, b) =>
            String(a.name).split('::').length - String(b.name).split('::').length ||
            String(a.name).localeCompare(String(b.name)),
        );
      for (const deck of ordered) {
        const id = folderIds.get(String(deck.id))!,
          parts = String(deck.name).split('::'),
          title = parts.pop()!,
          parent = parts.length ? deckNames.get(parts.join('::')) : null;
        if (parts.length && !parent) throw Error(t('Anki 子牌组缺少父级。'));
        const parentFolderId = parent ? folderIds.get(String(parent.id))! : null;
        const folderExists = existing.has('deck:' + deck.id);
        if (!folderExists) {
          add.run(
            id,
            parentFolderId,
            'folder',
            title,
            '',
            '',
            position++,
            JSON.stringify({ anki: { sourceKey, deck } }),
            iso,
            iso,
            null,
            0,
          );
          repository.index(id);
          link.run(id, sourceKey, 'deck:' + deck.id, JSON.stringify({ deckId: String(deck.id) }));
        }
        const reviewId = reviewDeckId(id);
        const current = repository.deck().get(reviewId);
        const config = configs.get(String(deck.conf ?? '1'));
        if (current) {
          if (current.deleted_at === null && adoptParameters === true)
            repository.parameters(reviewId, config, deck.desiredRetention, now);
          reviewDeckIds.set(id, current.deleted_at === null ? reviewId : DEFAULT_REVIEW_DECK_ID);
          continue;
        }
        const folderPosition = Number(repository.position().get(id)!.position);
        const parentId = parentFolderId ? (reviewDeckIds.get(parentFolderId) ?? null) : null;
        repository.addDeck().run(reviewId, parentId, title, folderPosition, now, now);
        reviewDeckIds.set(id, reviewId);
        repository.record(
          {
            scope: 'review_deck',
            a: reviewId,
            b: '__container__',
            state: 'on',
            payload: { title, parentId, position: folderPosition },
          },
          now,
        );
        if (adoptParameters === false) continue;
        if (adoptParameters === true) {
          repository.parameters(reviewId, config, deck.desiredRetention, now);
          continue;
        }
        const legacy = config ?? configs.get('1');
        if (!legacy) throw Error(t('Anki 牌组缺少选项预设。'));
        const stored =
          folderExists && !repository.ascendingTodoPriority ? repository.overrides().get(id)?.overrides : null;
        if (typeof stored === 'string') {
          repository.addPreset().run(reviewId, stored, now);
        } else {
          repository.parameters(reviewId, legacy, deck.desiredRetention, now, true);
          if (!repository.ascendingTodoPriority && !folderExists)
            repository.parameters(id, legacy, deck.desiredRetention, now, true);
        }
      }
      for (const item of cards) {
        const mapped = existing.get('card:' + item.card.id);
        if (mapped) {
          cardIds.set(String(item.card.id), mapped);
          const note = repository.getNode(mapped);
          if (!note || note.kind === 'folder') continue;
          const repair = (text: string) =>
            text.replace(/\[缺失附件：([^\]\r\n]+)\]/g, (marker, name: string) => {
              const asset = media.get(name);
              return asset ? '![[asset:' + asset + ']]' : marker;
            });
          const content = repair(note.content),
            answer = repair(note.answer);
          if (content !== note.content || answer !== note.answer)
            repository.repairMedia(mapped, note.revision, content, answer);
          continue;
        }
        const c = item.card,
          id = '820' + String(c.id),
          folderId = folderIds.get(String(c.odid || c.did));
        if (!folderId) throw Error(t('Anki 卡片缺少牌组。'));
        cardIds.set(String(c.id), id);
        const content = rewrite(item.question),
          answer = rewrite(item.answer),
          stage = Number(c.type);
        add.run(
          id,
          folderId,
          'cloze',
          allocateTitle(
            repository.ascendingTodoPriority && !String(item.title ?? '').trim() ? repository.blankTitle() : item.title,
          ),
          content,
          answer,
          position++,
          JSON.stringify({
            anki: {
              sourceKey,
              card: c,
              noteId: String(item.noteId),
              modelId: String(item.modelId),
              fields: item.fields,
              tags: item.tags,
              originalQuestion: item.rawQuestion,
              originalAnswer: item.rawAnswer,
            },
          }),
          new Date(Number(c.id)).toISOString(),
          new Date(Number(c.mod) * 1000).toISOString(),
          folderId,
          1,
        );
        repository.index(id, { deferBody: true });
        const reviewId = reviewDeckIds.get(folderId) ?? DEFAULT_REVIEW_DECK_ID;
        const preset =
          repository.overrides().get(reviewId) ??
          (repository.ascendingTodoPriority ? undefined : repository.overrides().get(folderId));
        const conf = JSON.parse(String(preset?.overrides ?? '{}'));
        const due = c.odid ? Number(c.odue) : Number(c.due);
        const dueAt =
          stage === 0
            ? now
            : stage === 2 || c.queue === 3 || due < 1000000000
              ? dayStart + (due - today) * 86400000
              : due * 1000;
        let data: Row = {};
        try {
          data = JSON.parse(c.data || '{}');
        } catch {
          // Anki 卡片自定义 JSON 损坏时回退为空对象
        }
        const last =
          stage === 0
            ? null
            : Number(data.lrt) * 1000 ||
              lastReview.get(String(c.id)) ||
              Math.min(now, dueAt - Number(c.ivl) * 86400000);
        const remaining = Number(c.left) % 1000,
          steps = (stage === 3 ? conf.relearningSteps : conf.learningSteps) ?? [];
        const state = {
          cardId: id,
          stability: Number(item.memory?.stability || 0),
          difficulty: Number(item.memory?.difficulty || 0),
          state: stage,
          scheduleStatus: stage === 0 ? 'new' : stage === 2 ? 'review' : 'learning',
          dueAt: new Date(dueAt).toISOString(),
          lastReviewAt: last ? new Date(last).toISOString() : null,
          reps: Number(c.reps),
          lapses: Number(c.lapses),
          scheduledDays: Number(c.ivl),
          learningStep: stage === 1 || stage === 3 ? Math.max(0, steps.length - remaining) : 0,
        };
        if (stage !== 0 && (!state.stability || !state.difficulty))
          throw Error(t('Anki 已学卡片缺少可恢复的记忆状态：{0}', c.id));
        repository.addReview().run(id, JSON.stringify(state), dueAt, c.queue === -1 ? 0 : 1, now, stage, reviewId);
        if (reviewId !== DEFAULT_REVIEW_DECK_ID)
          repository.record(
            {
              scope: 'review_deck_card',
              a: id,
              b: '__membership__',
              state: 'on',
              payload: { containerId: reviewId },
            },
            now,
          );
        link.run(
          id,
          sourceKey,
          'card:' + c.id,
          JSON.stringify({ noteId: String(item.noteId), cardId: String(c.id), templateOrdinal: c.ord }),
        );
      }
      const rawLog = repository.rawLog();
      const log = repository.reviewLog();
      const affectedNodes = new Set<string>();
      for (const line of reviews) {
        const row = JSON.parse(line),
          nodeId = cardIds.get(String(row.cid)) || existing.get('card:' + row.cid) || null;
        rawLog.run(sourceKey, String(row.id), String(row.cid), nodeId, Number(row.id), line);
        if (nodeId) {
          affectedNodes.add(nodeId);
          report.linkedHistory++;
          if (row.ease >= 1 && row.ease <= 4) {
            const eventId =
              'anki:' +
              createHash('sha256')
                .update(sourceKey + ':' + row.id)
                .digest('hex');
            if (
              log.run(
                eventId,
                nodeId,
                Number(row.id),
                row.ease,
                'anki:historical',
                'null',
                'null',
                JSON.stringify({ sourceKey, anki: row }),
              ).changes
            )
              repository.appendReview(eventId);
          }
        } else report.unlinkedHistory++;
      }
      if (affectedNodes.size) repository.annotateHistory([...affectedNodes]);
      repository.enablePush().run(sourceKey);
      repository.addTags().run(sourceKey);
      repository.addReading().run(now, sourceKey);
      repository
        .updateSource()
        .run(
          JSON.stringify({ objects, report, mediaNames: { ...prior?.mediaNames, ...Object.fromEntries(media) } }),
          sourceKey,
        );
      repository.markSeeded();
    });
  } catch (error) {
    if (copiedFiles.size) {
      const cleanupErrors: unknown[] = [];
      try {
        repository.transaction(() => {
          const registered = repository.registeredAsset();
          for (const path of copiedFiles) {
            if (registered.get(path)) continue;
            try {
              rmSync(join(repository.dataDir, 'assets', path), { force: true });
            } catch (cleanupError) {
              cleanupErrors.push(cleanupError);
            }
          }
        });
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      if (cleanupErrors.length) throw Error([error, ...cleanupErrors].map(String).join('\n'), { cause: error });
    }
    throw error;
  }
  return report;
}
