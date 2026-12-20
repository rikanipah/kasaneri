/** 将复习牌组、检测卡及可选的有效评分映射到 Anki 兼容集合。 */
import { projectStoredDocuments, type StoredDocuments } from '../../content/document';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import MarkdownIt from 'markdown-it';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import { DEFAULT_SETTINGS, normalizeSettings, type StudySettings } from '../../core/settings';
import { dayStartMs, studyDayInterval } from '../../core/study-day';
import { t } from '../../core/i18n';

type Row = Record<string, SQLOutputValue>;
const schema = `
CREATE TABLE col(id integer primary key,crt integer,mod integer,scm integer,ver integer,dty integer,usn integer,ls integer,conf text,models text,decks text,dconf text,tags text);
CREATE TABLE notes(id integer primary key,guid text,mid integer,mod integer,usn integer,tags text,flds text,sfld integer,csum integer,flags integer,data text);
CREATE TABLE cards(id integer primary key,nid integer,did integer,ord integer,mod integer,usn integer,type integer,queue integer,due integer,ivl integer,factor integer,reps integer,lapses integer,left integer,odue integer,odid integer,flags integer,data text);
CREATE TABLE revlog(id integer primary key,cid integer,usn integer,ease integer,ivl integer,lastIvl integer,factor integer,time integer,type integer);
CREATE TABLE graves(usn integer,oid integer,type integer);
CREATE INDEX ix_notes_usn ON notes(usn);
CREATE INDEX ix_cards_usn ON cards(usn);
CREATE INDEX ix_revlog_usn ON revlog(usn);
CREATE INDEX ix_cards_nid ON cards(nid);
CREATE INDEX ix_cards_sched ON cards(did,queue,due);
CREATE INDEX ix_revlog_cid ON revlog(cid);
CREATE INDEX ix_notes_csum ON notes(csum);`;

function model(id: number) {
  return {
    id,
    name: 'Kasaneri',
    type: 0,
    mod: 0,
    usn: 0,
    sortf: 0,
    did: null,
    flds: ['Front', 'Back', 'Title'].map((name, ord) => ({
      name,
      ord,
      sticky: false,
      rtl: false,
      font: 'Arial',
      size: 20,
    })),
    tmpls: [
      {
        name: 'Card',
        ord: 0,
        qfmt: '{{Front}}',
        afmt: '{{FrontSide}}<hr id=answer>{{Back}}',
        bqfmt: '',
        bafmt: '',
        did: null,
      },
    ],
    css: '.card {font:20px sans-serif;text-align:left;overflow-wrap:anywhere} img {max-width:100%}',
    latexPre: '',
    latexPost: '',
    latexsvg: false,
    req: [[0, 'all', [0]]],
  };
}

function minutes(steps: string[]) {
  return steps
    .map(step => Number.parseFloat(step) * ({ s: 1 / 60, m: 1, h: 60, d: 1440 }[step.slice(-1)] ?? 1))
    .filter(value => value > 0);
}

function deckConfig(id: number, settings: StudySettings) {
  return {
    id,
    mod: 0,
    name: id === 1 ? 'Default' : 'Kasaneri ' + id,
    usn: 0,
    maxTaken: 60,
    autoplay: true,
    timer: 0,
    replayq: true,
    dyn: false,
    new: {
      bury: false,
      delays: settings.enableShortTerm ? minutes(settings.learningSteps) : [],
      initialFactor: 2500,
      ints: [1, 4, 0],
      order: 1,
      perDay: settings.newPerDay ?? 9999,
    },
    rev: {
      bury: false,
      ease4: 1.3,
      ivlFct: 1,
      maxIvl: settings.maximumInterval,
      perDay: settings.reviewPerDay ?? 9999,
      hardFactor: 1.2,
    },
    lapse: {
      delays: settings.enableShortTerm ? minutes(settings.relearningSteps) : [],
      leechAction: settings.leechAction === 'tag' ? 1 : 0,
      leechFails: settings.leechThreshold,
      minInt: 1,
      mult: 0,
    },
    fsrsParams6: settings.fsrsVersion === 'FSRS-6' && settings.fsrsWeights.length === 21 ? settings.fsrsWeights : [],
    desiredRetention: settings.desiredRetention,
  };
}

function readDecks(db: DatabaseSync, global: StudySettings, memory: boolean) {
  const decks: Record<
    string,
    { id: number; name: string; conf: number; [field: string]: string | number | boolean | number[] }
  > = {};
  const configs: Record<string, ReturnType<typeof deckConfig>> = { 1: deckConfig(1, global) };
  const resolved = new Map<string, { id: number; name: string; settings: StudySettings; conf: number }>();
  const read = db.prepare(
    'SELECT d.title,d.parent_id,s.overrides FROM review_decks d LEFT JOIN deck_settings s ON s.folder_id=d.id WHERE d.id=? AND d.deleted_at IS NULL',
  );
  const names = new Set<string>();
  function resolve(
    key: string,
    parents = new Set<string>(),
  ): { id: number; name: string; settings: StudySettings; conf: number } {
    const found = resolved.get(key);
    if (found) return found;
    if (parents.has(key)) throw Error(t('导出未完成。'));
    parents.add(key);
    const row = read.get(key);
    const parent = row?.parent_id ? resolve(String(row.parent_id), parents) : null;
    const id = resolved.size + 1;
    const title =
      key === DEFAULT_REVIEW_DECK_ID
        ? 'Default'
        : String(row?.title || t('未命名'))
            .replaceAll('::', '：')
            .trim();
    const base = (parent ? parent.name + '::' : '') + title;
    let name = base;
    let suffix = 1;
    while (names.has(name.toLowerCase())) name = base + ' (' + ++suffix + ')';
    names.add(name.toLowerCase());
    const settings = normalizeSettings({
      ...(parent?.settings ?? global),
      ...(memory && row?.overrides ? JSON.parse(String(row.overrides)) : {}),
    });
    const conf = memory && row?.overrides ? id : (parent?.conf ?? 1);
    if (conf === id) configs[id] = deckConfig(id, settings);
    decks[id] = {
      id,
      name,
      mod: 0,
      usn: 0,
      lrnToday: [0, 0],
      revToday: [0, 0],
      newToday: [0, 0],
      timeToday: [0, 0],
      collapsed: false,
      browserCollapsed: false,
      desc: '',
      dyn: 0,
      conf,
      extendNew: 0,
      extendRev: 0,
    };
    const entry = { id, name, settings, conf };
    resolved.set(key, entry);
    return entry;
  }
  resolve(DEFAULT_REVIEW_DECK_ID);
  for (const row of db.prepare('SELECT id FROM review_decks WHERE deleted_at IS NULL ORDER BY id').iterate())
    resolve(String(row.id));
  return { decks, configs, resolved };
}

function reviewHistory(db: DatabaseSync, out: DatabaseSync, ids: Map<string, number>) {
  const insert = out.prepare('INSERT INTO revlog VALUES(?,?,0,?,?,?,?,?,?)');
  let last = 0;
  for (const row of db
    .prepare(
      'SELECT * FROM hist.review_log WHERE undone_at IS NULL AND rating BETWEEN 1 AND 4 ORDER BY reviewed_at,rowid',
    )
    .iterate()) {
    const card = ids.get(String(row.node_id));
    if (!card) continue;
    const original = JSON.parse(String(row.details || '{}'))?.anki;
    const next = JSON.parse(String(row.after_state || 'null'));
    const before = Number(row.before_stage);
    const type = before === 2 ? 1 : before === 3 ? 2 : 0;
    const interval =
      Number(next?.scheduledDays) ||
      -Math.max(1, Math.round((Date.parse(next?.dueAt) - Number(row.reviewed_at)) / 1000) || 1);
    last = Math.max(last + 1, Number(row.reviewed_at));
    insert.run(
      last,
      card,
      row.rating,
      original?.ivl ?? interval,
      original?.lastIvl ?? row.last_interval ?? 0,
      original?.factor ?? 0,
      original?.time ?? row.duration_ms ?? 0,
      original?.type ?? type,
    );
  }
}

function schedule(row: Row, created: number, hour: number, position: number, memory: boolean, settings: StudySettings) {
  if (!memory) return [0, 0, position, 0, 0, 0, 0, 0, '{}'] as const;
  const stage = Number(row.stage);
  const learning = stage === 1 || stage === 3;
  const steps = stage === 3 ? settings.relearningSteps : settings.learningSteps;
  const remaining = learning ? Math.max(1, steps.length - Number(row.learning_step)) : 0;
  const short = learning && !row.day_learning;
  const queue = !row.enabled ? -1 : Number(row.buried_until) > Date.now() ? -3 : learning ? (short ? 1 : 3) : stage;
  const due =
    stage === 0
      ? position
      : short
        ? Math.floor(Number(row.due_at) / 1000)
        : studyDayInterval(created, Number(row.due_at), hour);
  const state = JSON.parse(String(row.state || '{}')) || {};
  const stability = Number(row.stability || state.stability),
    difficulty = Number(row.difficulty || state.difficulty);
  const last = Number(row.last_review_at) || Date.parse(state.lastReviewAt);
  const data = {
    ...(stability > 0 && difficulty > 0 ? { s: stability, d: difficulty } : {}),
    ...(last > 0 ? { lrt: Math.floor(last / 1000) } : {}),
  };
  return [
    stage,
    queue,
    due,
    Number(row.scheduled_days || state.scheduledDays || 0),
    stage ? 2500 : 0,
    Number(row.reps),
    Number(row.lapses),
    remaining * 1001,
    JSON.stringify(data),
  ] as const;
}

export function writeAnkiCollection(
  db: DatabaseSync,
  folder: string,
  memory: boolean,
  media: (text: string) => string,
) {
  const out = new DatabaseSync(join(folder, 'collection.anki2'));
  try {
    out.exec(schema);
    out.exec('BEGIN');
    const now = Date.now();
    const settings = memory
      ? normalizeSettings(
          JSON.parse(String(db.prepare("SELECT value FROM settings WHERE key='studySettings'").get()?.value || '{}')),
        )
      : DEFAULT_SETTINGS;
    const hour = settings.dayStartHour;
    const created = dayStartMs(Date.UTC(2000, 0, 2, 12), hour);
    const { decks, configs, resolved } = readDecks(db, settings, memory);
    const renderer = new MarkdownIt({ html: false, breaks: true });
    const html = (text: string) => renderer.render(media(text)).replaceAll('\u001f', '');
    const note = out.prepare("INSERT INTO notes VALUES(?,?,?,?,0,?,?,?, ?,0,'')");
    const card = out.prepare('INSERT INTO cards VALUES(?,?,?,0,?,0,?,?,?,?,?,?,?,?,0,0,0,?)');
    const tags = db.prepare('SELECT tag FROM node_tags WHERE node_id=?');
    const ids = new Map<string, number>();
    let position = 1;
    const rows = db.prepare(
      "SELECT n.title,n.content,n.answer,n.content_objects,n.answer_objects,n.created_at,r.* FROM review_cards r JOIN nodes n ON n.id=r.node_id WHERE n.deleted_at IS NULL AND n.kind='cloze' ORDER BY n.created_at,n.id",
    );
    let previous = 0;
    for (const row of rows.iterate()) {
      const node = String(row.node_id);
      const id = Math.max(previous + 1, Date.parse(String(row.created_at)) || now);
      previous = id;
      ids.set(node, id);
      const documents = projectStoredDocuments(row as Row & StoredDocuments);
      const front = html(documents.content || String(row.title));
      const fields = [front, html(documents.answer), html(String(row.title))].join('\x1f');
      const plain = front.replace(/<[^>]*>/g, '').trim();
      const hash = createHash('sha1').update(plain).digest().readUInt32BE();
      const guid = createHash('sha256').update(node).digest('hex').slice(0, 16);
      const labels = tags
        .all(node)
        .map(item => String(item.tag).replace(/\s+/g, '_'))
        .filter(tag => !['leech', 'buried', 'hold', 'later'].includes(tag) || (memory && tag === 'leech'));
      const modified = Math.floor(now / 1000);
      note.run(id, guid, now, modified, labels.length ? ' ' + labels.join(' ') + ' ' : '', fields, plain, hash);
      const deck = resolved.get(String(row.review_deck_id)) ?? resolved.get(DEFAULT_REVIEW_DECK_ID)!;
      card.run(id, id, deck.id, modified, ...schedule(row, created, hour, position++, memory, deck.settings));
    }
    if (memory) reviewHistory(db, out, ids);
    const config = {
      creationOffset: new Date(created).getTimezoneOffset(),
      sched2021: true,
      curModel: now,
      curDeck: 1,
      activeDecks: [1],
      schedVer: 2,
      nextPos: position,
      rollover: hour,
      fsrs: true,
    };
    out
      .prepare("INSERT INTO col VALUES(1,?,?,?,11,0,0,0,?,?,?,?,'{}')")
      .run(
        Math.floor(created / 1000),
        now,
        now,
        ...[config, { [now]: model(now) }, decks, configs].map(item => JSON.stringify(item)),
      );
    out.exec('COMMIT');
    return ids.size;
  } finally {
    out.close();
  }
}
