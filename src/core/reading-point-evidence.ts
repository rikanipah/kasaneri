/** 阅读点事件格式校验与文档指纹证明，供 data 与 sync 层共用。 */
import { createHash } from 'node:crypto';
import { t } from './i18n';
import type { Material } from './model';

export type Point = {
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

export const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const isHash = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
export const validId = (s: unknown) => typeof s === 'string' && s === s.trim() && s.length > 0 && s.length <= 128;
export const pointKey = (id: string) => `cardReadingPoints:${id}` as const;
export const historyKey = (id: string) => `syncPointHistoryV1:${id}` as const;

export function checkPoint(condition: unknown): asserts condition {
  if (!condition) throw Error(t('阅读点数据或版本无效，已保留原值。'));
}

export function normalize(value: unknown, local = false): Point {
  const p = value as Point;
  checkPoint(p && validId(p.id) && typeof p.name === 'string' && p.name.trim() && p.name.length <= 120);
  checkPoint(Object.keys(p).every(k => ['id', 'name', 'section', 'ranges'].includes(k)));
  const section = local && p.section === undefined ? 'question' : p.section;
  checkPoint(section === 'answer' || section === 'question');
  checkPoint(Array.isArray(p.ranges) && p.ranges.length && p.ranges.length <= 32);
  const ranges = p.ranges.map(r => {
    checkPoint(Number.isSafeInteger(r?.start) && Number.isSafeInteger(r?.end) && r.start >= 0 && r.end > r.start);
    checkPoint(Object.keys(r).every(k => k === 'start' || k === 'end'));
    return { start: r.start, end: r.end };
  });
  return { id: p.id, name: p.name, section, ranges };
}

export function documentId(node: Pick<Material, 'content' | 'answer' | 'documents'>): string {
  // 投影正文覆盖附件标识与顺序，编辑器原文覆盖 U+FFFC 坐标。
  return sha([node.content, node.answer, node.documents?.content.text, node.documents?.answer.text]);
}

export function fits(p: Point, node: Pick<Material, 'content' | 'answer' | 'documents'>) {
  const field = p.section === 'answer' ? 'answer' : 'content';
  const text = node.documents?.[field].text ?? node[field];
  return p.ranges.every(r => r.end <= text.length);
}

export function make(
  card: string,
  point: string,
  document: string,
  parent: string | null,
  value: Point | null,
): PointEvent {
  const event = sha(['point-v1', card, point, document, parent, value]);
  return { event, card, point, document, parent, value };
}

// 未移动的点不因无关正文编辑逐次新增事件。只对已核对并正在本机显示的点附上当前文档证明。
export function binding(event: string, document: string) {
  return { document, checksum: sha(['point-document-v1', event, document]) };
}

export function parse(card: string, raw: unknown): PointEvent {
  const e = raw as PointEvent;
  checkPoint(e && e.card === card && validId(e.point) && isHash(e.document) && (e.parent === null || isHash(e.parent)));
  const value = e.value === null ? null : normalize(e.value);
  checkPoint(value ? value.id === e.point : e.parent !== null);
  const normalized = make(card, e.point, e.document, e.parent, value);
  checkPoint(e.event === normalized.event);
  if (e.binding !== undefined) {
    checkPoint(isHash(e.binding?.document));
    const expected = binding(e.event, e.binding.document);
    checkPoint(expected.checksum === e.binding.checksum);
    normalized.binding = expected;
  }
  return normalized;
}

export const pointEvidence = { parse, documentId, fits, normalize, pointKey, historyKey };
