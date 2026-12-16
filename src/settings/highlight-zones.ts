/** 三区高亮显隐分工：体系区仅放行关联与阅读点，待办与复习区六类全量显隐。 */
import type { HighlightKey, HighlightVisibility } from '../core/model';

/** 全部六类高亮键：原五类锚点高亮与锚点层阅读点高亮。 */
export const HIGHLIGHT_KEYS: readonly HighlightKey[] = [
  'extract',
  'cloze',
  'topic',
  'related',
  'prerequisite',
  'readingPoint',
];

/** 体系区仅显示与响应的两类高亮。 */
export const SYSTEM_HIGHLIGHT_KEYS: readonly HighlightKey[] = ['related', 'readingPoint'];

export type HighlightToggleKey = HighlightKey | 'all';

/** 新建卡片读不到历史设置时的默认显隐（全部开启，阅读点默认开启）。 */
export function createDefaultHighlightVisibility(): HighlightVisibility {
  return { extract: true, cloze: true, topic: true, related: true, prerequisite: true, readingPoint: true };
}

/** 兼容旧版缺少 readingPoint 键或先修缺省的 highlights:<id> 值，非法值退回默认开启。 */
export function normalizeHighlightVisibility(raw: unknown): HighlightVisibility {
  const source = new Map<string, unknown>(
    raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw) : [],
  );
  const pick = (key: HighlightKey, fallback: boolean): boolean => {
    const value = source.get(key);
    return typeof value === 'boolean' ? value : fallback;
  };
  const related = pick('related', true);
  return {
    extract: pick('extract', true),
    cloze: pick('cloze', true),
    topic: pick('topic', true),
    related,
    prerequisite: pick('prerequisite', related),
    readingPoint: pick('readingPoint', true),
  };
}

/** 体系区实际渲染集合：只放行关联与阅读点，其余四类强制关闭。 */
export function systemZoneHighlights(raw: HighlightVisibility): HighlightVisibility {
  const current = normalizeHighlightVisibility(raw);
  return {
    extract: false,
    cloze: false,
    topic: false,
    related: current.related,
    prerequisite: false,
    readingPoint: current.readingPoint,
  };
}

/** 按区域返回实际生效的高亮集合。 */
export function effectiveHighlightVisibility(raw: HighlightVisibility, systemZone: boolean): HighlightVisibility {
  return systemZone ? systemZoneHighlights(raw) : normalizeHighlightVisibility(raw);
}

/** 当前区域可显示在底部高亮开关中的键列表。 */
export function zoneHighlightKeys(systemZone: boolean): readonly HighlightKey[] {
  return systemZone ? SYSTEM_HIGHLIGHT_KEYS : HIGHLIGHT_KEYS;
}

export function isHighlightControlVisible(systemZone: boolean, key: HighlightKey): boolean {
  return !systemZone || SYSTEM_HIGHLIGHT_KEYS.includes(key);
}

function allEnabled(current: HighlightVisibility, keys: readonly HighlightKey[]): boolean {
  return keys.every(key => current[key]);
}

/** 切换高亮显隐：体系区只翻转关联/阅读点（全部键同时翻转这两类），其余区域翻转全部六类。 */
export function toggleHighlightVisibility(
  raw: HighlightVisibility,
  systemZone: boolean,
  key: HighlightToggleKey,
): HighlightVisibility {
  const current = normalizeHighlightVisibility(raw);
  if (systemZone) {
    if (key === 'all') {
      const next = !allEnabled(current, SYSTEM_HIGHLIGHT_KEYS);
      return { ...current, related: next, readingPoint: next };
    }
    if (!SYSTEM_HIGHLIGHT_KEYS.includes(key)) return current;
    return { ...current, [key]: !current[key] };
  }
  if (key === 'all') {
    const next = !allEnabled(current, HIGHLIGHT_KEYS);
    return {
      extract: next,
      cloze: next,
      topic: next,
      related: next,
      prerequisite: next,
      readingPoint: next,
    };
  }
  return { ...current, [key]: !current[key] };
}

/** 按钮 aria-pressed 状态：全部键表示当前区域内全部受控高亮是否都开启。 */
export function isHighlightToggleActive(
  raw: HighlightVisibility,
  systemZone: boolean,
  key: HighlightToggleKey,
): boolean {
  const current = normalizeHighlightVisibility(raw);
  if (key === 'all') return allEnabled(current, zoneHighlightKeys(systemZone));
  if (!isHighlightControlVisible(systemZone, key)) return false;
  return current[key];
}
