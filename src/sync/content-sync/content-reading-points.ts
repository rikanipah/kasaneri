/** 远端只提供正文。本机阅读点只在可证明坐标对应时移动，不能用对端点集覆盖。 */
import { createHash } from 'node:crypto';
import { cardDocuments, type AttachmentDocument } from '../../core/attachment-document';
import type { CardContent, Repository } from '../../core/model';
import { deleteSetting } from '../store';

const separator = '\n\n---\n\n';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Receipt = { version: string; original: string; points: string };
type Point = { section?: string; ranges: { start: number; end: number }[] };

function samePrefix(a: AttachmentDocument, b: AttachmentDocument, n: number) {
  return (
    a.text.slice(0, n) === b.text.slice(0, n) &&
    JSON.stringify(a.objects.filter(o => o.at < n)) === JSON.stringify(b.objects.filter(o => o.at < n))
  );
}

export function planReadingPointMove(
  db: Pick<Repository, 'getSetting' | 'getNode' | 'setSetting'> & Parameters<typeof deleteSetting>[0],
  id: string,
  target: CardContent,
  previous: () => string | undefined,
): false | undefined | ((version: string) => void) {
  if (target.kind === 'folder') return;
  const key = 'cardReadingPoints:' + id;
  const receipt = 'kindPointMove:' + id;
  const raw = db.getSetting(key);
  const saved = db.getSetting(receipt) as Receipt | null;
  if (raw == null && !saved) return;
  const node = db.getNode(id, true);
  if (!node) return false;
  if (node.content === target.content && node.answer === target.answer && node.kind === target.kind) return;
  const forward =
    node.kind === 'cloze' &&
    node.answer.length > 0 &&
    target.answer === '' &&
    target.content === node.content + separator + node.answer;
  const reverse =
    target.kind === 'cloze' &&
    target.answer.length > 0 &&
    node.answer === '' &&
    node.content === target.content + separator + target.answer;
  if (
    reverse &&
    saved &&
    (saved.version !== previous() ||
      saved.points !== digest(raw ?? null) ||
      saved.original !== digest([target.content, target.answer]))
  )
    return false;
  if (raw == null) return () => deleteSetting(db, receipt);
  const points = (Array.isArray(raw) ? raw : (raw as { points?: Point[] }).points) as Point[] | undefined;
  if (!Array.isArray(points) || points.length > 200) return false;
  if (!points.length) return saved ? () => deleteSetting(db, receipt) : undefined;
  const from = cardDocuments(node.content, node.answer, node.documents);
  const to = cardDocuments(target.content, target.answer);
  const split = reverse ? to : from;
  const merged = reverse ? from : to;
  const offset = split.content.text.length + separator.length;
  if (
    (forward || reverse) &&
    (merged.content.text !== split.content.text + separator + split.answer.text ||
      JSON.stringify(merged.content.objects) !==
        JSON.stringify([...split.content.objects, ...split.answer.objects.map(o => ({ ...o, at: o.at + offset }))]))
  )
    return false;
  let moved = false;
  const next: Point[] = [];
  for (const point of points) {
    if (
      !point ||
      !Array.isArray(point.ranges) ||
      !point.ranges.length ||
      point.ranges.length > 32 ||
      (point.section !== undefined && point.section !== 'question' && point.section !== 'answer')
    )
      return false;
    const section = point.section === 'answer' ? 'answer' : 'content';
    let end = 0;
    for (const r of point.ranges) {
      if (
        !Number.isSafeInteger(r?.start) ||
        !Number.isSafeInteger(r?.end) ||
        r.start < 0 ||
        r.end <= r.start ||
        r.end > from[section].text.length
      )
        return false;
      end = Math.max(end, r.end);
    }
    if (samePrefix(from[section], to[section], end)) {
      next.push(point);
      continue;
    }
    if (
      !(forward && section === 'answer') &&
      !(reverse && saved && section === 'content' && point.ranges.every(r => r.start >= offset))
    )
      return false;
    const shift = reverse ? -offset : offset;
    next.push({
      ...point,
      section: reverse ? 'answer' : 'question',
      ranges: point.ranges.map(r => ({ ...r, start: r.start + shift, end: r.end + shift })),
    });
    moved = true;
  }
  const value = Array.isArray(raw) ? next : { ...raw, points: next };
  if (moved && JSON.stringify(value).length > 65536) return false;
  return version => {
    if (moved) db.setSetting(key, value);
    if (forward && moved)
      db.setSetting(receipt, {
        version,
        original: digest([node.content, node.answer]),
        points: digest(value),
      });
    else if (saved) deleteSetting(db, receipt);
  };
}
