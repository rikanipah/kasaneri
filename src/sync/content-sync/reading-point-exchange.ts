/** 阅读点逐卡交换。每点独立核对前驱，收到分叉保留全部分支，等待裁决。 */
import { createHash } from 'node:crypto';
import type { CardContent, Material, Repository } from '../../core/model';
import { cardDocuments } from '../../core/attachment-document';
import { t } from '../../core/i18n';
import { hasPendingNode } from '../store';

type Point = {
  id: string;
  name: string;
  section: 'question' | 'answer';
  ranges: { start: number; end: number }[];
};
export type PointEvent = {
  event: string;
  card: string;
  point: string;
  document: string;
  parent: string | null;
  value: Point | null;
  binding?: { document: string; checksum: string };
};
type Ledger = { events: PointEvent[]; shown: string[]; document: string | null };
type Confirmation = { revision: number; raw: unknown };
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isHash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const validId = (s: unknown) => typeof s === 'string' && s === s.trim() && s.length > 0 && s.length <= 128;
const pointKey = (id: string) => `cardReadingPoints:${id}` as const;
const historyKey = (id: string) => `syncPointHistoryV1:${id}` as const;

function check(condition: unknown): asserts condition {
  if (!condition) throw Error(t('阅读点数据或版本无效，已保留原值。'));
}

function normalize(value: unknown, local = false): Point {
  const p = value as Point;
  check(p && validId(p.id) && typeof p.name === 'string' && p.name.trim() && p.name.length <= 120);
  check(Object.keys(p).every(k => ['id', 'name', 'section', 'ranges'].includes(k)));
  const section = local && p.section === undefined ? 'question' : p.section;
  check(section === 'answer' || section === 'question');
  check(Array.isArray(p.ranges) && p.ranges.length && p.ranges.length <= 32);
  const ranges = p.ranges.map(r => {
    check(Number.isSafeInteger(r?.start) && Number.isSafeInteger(r?.end) && r.start >= 0 && r.end > r.start);
    check(Object.keys(r).every(k => k === 'start' || k === 'end'));
    return { start: r.start, end: r.end };
  });
  return { id: p.id, name: p.name, section, ranges };
}

function documentId(node: Pick<Material, 'content' | 'answer' | 'documents'>): string {
  // 投影正文覆盖附件标识与顺序，编辑器原文覆盖 U+FFFC 坐标。
  return sha([node.content, node.answer, node.documents?.content.text, node.documents?.answer.text]);
}

function fits(p: Point, node: Pick<Material, 'content' | 'answer' | 'documents'>) {
  const field = p.section === 'answer' ? 'answer' : 'content';
  const text = node.documents?.[field].text ?? node[field];
  return p.ranges.every(r => r.end <= text.length);
}

function make(card: string, point: string, document: string, parent: string | null, value: Point | null): PointEvent {
  const event = sha(['point-v1', card, point, document, parent, value]);
  return { event, card, point, document, parent, value };
}

// 未移动的点不因无关正文编辑逐次新增事件。只对已核对并正在本机显示的点附上当前文档证明。
function binding(event: string, document: string) {
  return { document, checksum: sha(['point-document-v1', event, document]) };
}

function parse(card: string, raw: unknown): PointEvent {
  const e = raw as PointEvent;
  check(e && e.card === card && validId(e.point) && isHash(e.document) && (e.parent === null || isHash(e.parent)));
  const value = e.value === null ? null : normalize(e.value);
  check(value ? value.id === e.point : e.parent !== null);
  const normalized = make(card, e.point, e.document, e.parent, value);
  check(e.event === normalized.event);
  if (e.binding !== undefined) {
    check(isHash(e.binding?.document));
    const expected = binding(e.event, e.binding.document);
    check(expected.checksum === e.binding.checksum);
    normalized.binding = expected;
  }
  return normalized;
}

type PointKey = ReturnType<typeof pointKey>;
type HistoryKey = ReturnType<typeof historyKey>;
type PointReader = {
  getSetting(key: PointKey | HistoryKey): unknown;
  getNode(id: string): Readonly<Pick<Material, 'kind' | 'revision' | 'content' | 'answer' | 'documents'>> | null;
};
type LedgerWriter = PointReader & { setSetting(key: HistoryKey, value: Ledger): void };
type PointWriter = { setSetting(key: PointKey, value: unknown): void };
type PointStore = LedgerWriter & PointWriter & Pick<Repository, 'transaction'>;
type PointTransfer = Parameters<typeof hasPendingNode>[0] & Pick<Repository, 'transaction'>;

function exchange(
  db: LedgerWriter,
  id: string,
  incoming: unknown,
  confirmation?: Confirmation,
  applyTo?: PointWriter,
  protectedCard = false,
  awaitingContent = false,
) {
  check(validId(id) && Array.isArray(incoming) && incoming.length <= 2048);
  const prior = db.getSetting(historyKey(id)) as Ledger | null;
  const events = new Map<string, PointEvent>();
  for (const row of [...(prior?.events ?? []), ...incoming]) {
    const e = parse(id, row);
    events.set(e.event, e);
  }
  const shown = new Map<string, PointEvent>();
  for (const version of prior?.shown ?? []) {
    const e = events.get(version);
    check(e && !shown.has(e.point));
    shown.set(e.point, e);
  }
  const node = db.getNode(id);
  const doc = node ? documentId(node) : null;
  const raw = db.getSetting(pointKey(id));
  if (confirmation) check(node && node.revision === confirmation.revision && sha(raw) === sha(confirmation.raw));
  const ready =
    !protectedCard && node && node.kind !== 'folder' && (!prior?.document || prior.document === doc || confirmation);
  const items = raw == null ? [] : Array.isArray(raw) ? raw : (raw as { points?: unknown }).points;
  check(Array.isArray(items) && items.length <= 200);
  const points = new Map<string, Point>();
  const originals = new Map<string, unknown>();
  for (const item of items) {
    const p = normalize(item, true);
    check(!points.has(p.id));
    points.set(p.id, p);
    originals.set(p.id, item);
  }
  // 接收之前先记本机未发送的改动，绝不能把对方发来的新头当成本地删除的前驱。
  if (ready && doc) {
    for (const point of new Set([...shown.keys(), ...points.keys()])) {
      const before = shown.get(point);
      const value = points.get(point) ?? null;
      check(!value || fits(value, node));
      if (before && JSON.stringify(before.value) === JSON.stringify(value)) continue;
      const next = make(id, point, doc, before?.event ?? null, value);
      events.set(next.event, next);
      shown.set(point, next);
    }
  }
  const consumed = new Set<string>(),
    missing = new Set<string>();
  for (const e of events.values()) {
    if (!e.parent) continue;
    consumed.add(e.parent);
    const p = events.get(e.parent);
    if (!p) missing.add(e.point);
    else check(p.point === e.point);
  }
  const heads = new Map<string, PointEvent[]>();
  for (const e of events.values()) {
    if (consumed.has(e.event)) continue;
    const group = heads.get(e.point) ?? [];
    group.push(e);
    heads.set(e.point, group);
  }
  const conflicts: PointEvent[][] = [],
    deferred: string[] = [],
    applied: string[] = [];
  for (const [point, group] of heads) {
    if (missing.has(point)) {
      deferred.push(point);
      continue;
    }
    if (group.length > 1) {
      conflicts.push(group.sort((a, b) => a.event.localeCompare(b.event)));
      continue;
    }
    const e = group[0];
    if (shown.get(point)?.event === e.event) continue;
    if (!ready || awaitingContent || doc !== (e.binding?.document ?? e.document) || (e.value && !fits(e.value, node))) {
      deferred.push(point);
      continue;
    }
    if (!applyTo) continue;
    if (e.value) points.set(point, e.value);
    else points.delete(point);
    shown.set(point, e);
    applied.push(point);
  }
  if (applyTo && applied.length) {
    const changed = new Set(applied);
    const list = [...points.values()].map(p => (changed.has(p.id) ? p : originals.get(p.id)));
    const value = raw == null || Array.isArray(raw) ? list : { ...raw, points: list };
    check(list.length <= 200 && JSON.stringify(value).length <= 65536);
    applyTo.setSetting(pointKey(id), value);
  }
  const ledger: Ledger = {
    events: [...events.values()].map(e => {
      if (ready && doc && shown.get(e.point)?.event === e.event) {
        if (doc === e.document) delete e.binding;
        else e.binding = binding(e.event, doc);
      }
      return e;
    }),
    shown: [...shown.values()].map(e => e.event),
    document: ready ? doc : (prior?.document ?? null),
  };
  // 复用限额检查的序列化结果。跨端事件与绑定仍逐条验摘要。
  const encoded = JSON.stringify(ledger);
  if (events.size > 2048 || Buffer.byteLength(encoded) > 1024 * 1024)
    throw Error(t('阅读点同步历史超过限制，未保存此次修改。请保留当前窗口并先备份资料。'));
  if ((events.size || prior) && JSON.stringify(prior) !== encoded) db.setSetting(historyKey(id), ledger);
  return { applied, deferred, conflicts, events: ledger.events, needsDocumentCheck: !ready };
}

export function exchangeReadingPoints(
  db: PointStore & PointTransfer,
  id: string,
  incoming: unknown = [],
  protectedCard = false,
) {
  return db.transaction(() => exchange(db, id, incoming, undefined, db, protectedCard, hasPendingNode(db, id)));
}

/** 只登记已保存的本机点。导出不能在背后应用等待中的远端改动。 */
export function exportReadingPointEvents(db: LedgerWriter & PointTransfer, id: string, protectedCard: boolean) {
  return db.transaction(
    () => exchange(db, id, [], undefined, undefined, protectedCard || hasPendingNode(db, id)).events,
  );
}

/** 普通编辑导致旧坐标失效时，只有同一点唯一后继链才能证明移位或删除。 */
export function planPointEdit(db: LedgerWriter & PointWriter, id: string, target: CardContent): false | (() => void) {
  const node = db.getNode(id);
  const history = db.getSetting(historyKey(id)) as Ledger | null;
  if (!node || node.kind !== target.kind || !history || history.document !== documentId(node)) return false;
  const raw = db.getSetting(pointKey(id));
  const list = Array.isArray(raw) ? raw : (raw as { points?: unknown } | null)?.points;
  if (!Array.isArray(list) || !list.length) return false;
  const source = cardDocuments(node.content, node.answer, node.documents);
  const destination = { ...target, documents: cardDocuments(target.content, target.answer) };
  const doc = documentId(destination);
  const byId = new Map(history.events.map(e => [e.event, e]));
  const shown = new Map(history.shown.map(v => [byId.get(v)?.point, v]));
  const parents = new Set(history.events.map(e => e.parent));
  const heads = new Map<string, PointEvent[]>();
  for (const event of history.events) {
    if (parents.has(event.event)) continue;
    const group = heads.get(event.point) ?? [];
    group.push(event);
    heads.set(event.point, group);
  }
  const next: unknown[] = [];
  const replaced = new Map<string, string>();
  for (const item of list) {
    const point = normalize(item, true);
    const version = shown.get(point.id);
    if (!version || sha(byId.get(version)?.value ?? null) !== sha(point)) return false;
    const group = heads.get(point.id);
    if (!group || group.length !== 1) return false;
    const head = group[0];
    if (head.event === version) {
      const field = point.section === 'answer' ? 'answer' : 'content';
      const before = source[field],
        after = destination.documents[field];
      const end = Math.max(...point.ranges.map(r => r.end));
      if (
        before.text.slice(0, end) !== after.text.slice(0, end) ||
        sha(before.objects.filter(o => o.at < end)) !== sha(after.objects.filter(o => o.at < end))
      )
        return false;
      next.push(item);
      continue;
    }
    if ((head.binding?.document ?? head.document) !== doc || (head.value && !fits(head.value, destination)))
      return false;
    let cursor = head;
    while (cursor.event !== version) {
      const parent = cursor.parent && byId.get(cursor.parent);
      if (!parent || parent.point !== point.id) return false;
      cursor = parent;
    }
    replaced.set(version, head.event);
    if (head.value) next.push(head.value);
  }
  const value = Array.isArray(raw) ? next : { ...(raw as object), points: next };
  if (!replaced.size || JSON.stringify(value).length > 65536) return false;
  return () => {
    db.setSetting(pointKey(id), value);
    db.setSetting(historyKey(id), {
      ...history,
      shown: history.shown.map(version => replaced.get(version) ?? version),
    });
  };
}

/** 原改型已记录前态。撤销先由原业务检查卡片版本、清除代次及点位摘要，再记录其结果。 */
export function withReadingPointUndo<T>(
  db: LedgerWriter & Pick<Repository, 'transaction'>,
  id: string,
  undo: () => T,
): T {
  return db.transaction(() => {
    const result = undo();
    const raw = db.getSetting(pointKey(id));
    if (raw != null || db.getSetting(historyKey(id))) {
      const node = db.getNode(id);
      check(node);
      exchange(db, id, [], { revision: node.revision, raw });
    }
    return result;
  });
}

/** 保存前后只记录本机变化。禁止在用户写入中顺带应用未确认的远端事件。 */
export function withReadingPointSave<T>(
  db: PointStore,
  id: string,
  write: () => T,
  patch?: unknown,
  cardRevision?: number,
): T {
  return db.transaction(() => {
    const key = pointKey(id);
    const before = db.getSetting(key);
    const prior = db.getSetting(historyKey(id));
    if (patch === undefined && before == null && !prior) return write();
    const node = db.getNode(id);
    check(node && node.kind !== 'folder');
    const update = patch as { revision?: number; before?: unknown; value?: unknown; preserve?: boolean } | undefined;
    if (patch !== undefined) {
      check(update && typeof update === 'object' && (update.preserve === true || Array.isArray(update.value)));
      // 旧端未带基线时仅接受首次添加，绝不能盲写已有列表或覆盖墓碑。
      const first = update.revision === undefined && update.before === undefined && before == null && !prior;
      if (!first) {
        check(update.before !== undefined && sha(before) === sha(update.before));
        // 只有正文和阅读点共同基于同一旧修订时才提示卡片冲突。单独的阅读点错误仍按原规则拦截。
        if (cardRevision !== undefined && update.revision === cardRevision && cardRevision !== node.revision)
          throw Error(t('这篇卡片已在其他位置修改。当前编辑仍在窗口里，请复制内容后重新打开。'));
        check(update.revision === node.revision);
      }
    }
    if (update?.preserve === true && before == null && !prior) return write();
    const captured = exchange(db, id, []);
    check(!captured.needsDocumentCheck);
    const result = write();
    if (update && update.preserve !== true) {
      const replacement =
        before && typeof before === 'object' && !Array.isArray(before)
          ? { ...before, points: update.value }
          : update.value;
      check(JSON.stringify(replacement).length <= 65536);
      db.setSetting(key, replacement);
    }
    const current = db.getNode(id);
    check(current);
    exchange(db, id, [], { revision: current.revision, raw: db.getSetting(key) });
    return result;
  });
}
export const pointEvidence = { parse, documentId, fits, normalize, pointKey, historyKey };
