/** 改型时阅读点按编辑器文本坐标移动，附件在编辑器中只占一个字符。 */
import { createHash } from 'node:crypto';
import { t } from '../../core/i18n';
type ReadingPointAccess = {
  getSetting(key: `cardReadingPoints:${string}`): unknown;
  setSetting(key: `cardReadingPoints:${string}`, value: object): void;
};

function conflict(): never {
  throw Error(t('卡片已变化，无法撤销这次转换。'));
}

function movePoints(repo: ReadingPointAccess, id: string, offset: number, length: number, expected?: string) {
  const key = `cardReadingPoints:${id}` as const;
  const raw = repo.getSetting(key);
  const digest = (value: unknown) =>
    createHash('sha256')
      .update(JSON.stringify(value ?? null))
      .digest('hex');
  const undo = expected !== undefined;
  if (undo && digest(raw) !== expected) conflict();
  if (raw == null) return digest(raw);
  const list = Array.isArray(raw) ? raw : (raw as { points?: unknown }).points;
  if (!Array.isArray(list)) return conflict();
  let changed = false;
  const points = list.map(item => {
    if (!item || typeof item !== 'object') return conflict();
    if (!undo && item.section !== 'answer') return item;
    if (!Array.isArray(item.ranges) || !item.ranges.length) return conflict();
    if (undo && item.ranges.every((r: { end: number }) => r?.end <= offset)) return item;
    const ranges = item.ranges.map((range: { start: number; end: number }) => {
      const start = range?.start,
        end = range?.end;
      const first = undo ? offset : 0;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < first ||
        end <= start ||
        end > first + length
      )
        return conflict();
      const shift = undo ? -offset : offset;
      return { ...range, start: start + shift, end: end + shift };
    });
    changed = true;
    return { ...item, section: undo ? 'answer' : 'question', ranges };
  });
  if (!changed) return digest(raw);
  const value = Array.isArray(raw) ? points : { ...raw, points };
  if (JSON.stringify(value).length > 65536) conflict();
  repo.setSetting(key, value);
  return digest(value);
}

export function mergeReadingPoints(repo: ReadingPointAccess, id: string, offset: number, length: number) {
  return movePoints(repo, id, offset, length);
}

export function undoReadingPointMerge(
  repo: ReadingPointAccess,
  id: string,
  offset: number,
  length: number,
  expected?: string,
) {
  if (!expected) {
    if (repo.getSetting(`cardReadingPoints:${id}`) != null) conflict();
    return;
  }
  movePoints(repo, id, offset, length, expected);
}
