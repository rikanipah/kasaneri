/** 阅读点名称统一交由共享 Rust `uniqueName` 解析（同卡内已有名称，先占者保留，后操作者从 (2) 顺延）。 */
import { callRustDomain } from '../../core/rust-core';

export const MAX_READING_POINT_NAME = 120;

/** 单次名称解析：按 UTF-16 码元限制在 120 内，规则与移动端挂载库一致。 */
export function uniqueReadingPointName(desired: string, existing: Iterable<string>): string {
  return callRustDomain<string>('uniqueName', {
    desired: desired.trim(),
    existing: [...existing],
    maxLength: MAX_READING_POINT_NAME,
  });
}

type PointLike = { id?: unknown; name?: unknown };

function pointList(raw: unknown): PointLike[] {
  const list = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { points?: unknown }).points : raw;
  return Array.isArray(list) ? (list as PointLike[]) : [];
}

function names(raw: unknown): [string, string][] {
  return pointList(raw).flatMap(item =>
    typeof item?.id === 'string' && typeof item.name === 'string' && item.name.trim() ? [[item.id, item.name]] : [],
  );
}

/** 一次跨桥处理整张卡，不传正文和点位坐标。结构不合法的补丁仍交原校验拒绝。 */
export function resolveReadingPointPatchNames<T>(value: T, before: unknown): T {
  if (!Array.isArray(value) || !value.length) return value;
  const points = names(value);
  if (points.length !== value.length) return value;
  const resolved = callRustDomain<string[]>('readingPointNames', { before: names(before), points });
  if (resolved.every((name, i) => name === points[i][1])) return value;
  return value.map((point, i) => ({ ...point, name: resolved[i] })) as T;
}
