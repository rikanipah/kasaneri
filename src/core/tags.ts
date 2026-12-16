import { t } from './i18n';

/** Built-in spellings are accepted in either language. Persisted tags use stable values. */
export const TAG_LABELS: Record<string, string> = { hold: '留存判断', buried: '已搁置' };

const TAG_VALUES: Record<string, string> = {
  ...Object.fromEntries(Object.entries(TAG_LABELS).map(([tag, label]) => [label, tag] as const)),
  留存判定: 'hold',
};

export function tagLabel(tag: string): string {
  const label = TAG_LABELS[tag];
  return label ? t(label) : tag;
}

export function tagFromLabel(text: string): string {
  const value = text.replace(/\s+/gu, ' ').trim();
  return TAG_VALUES[value] ?? Object.entries(TAG_LABELS).find(([, label]) => t(label) === value)?.[0] ?? value;
}

export function splitTags(text: string): string[] {
  const tags: string[] = [];
  for (const part of String(text).split(/\s+/u)) {
    const tag = tagFromLabel(part).slice(0, 40);
    if (tag && !tags.includes(tag)) tags.push(tag);
  }
  return tags;
}
