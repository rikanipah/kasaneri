/** 校验待办难点选项，按最近文件夹逐项继承，不读取复习牌组配置。 */
import { t } from '../core/i18n';

export interface LaterRule {
  threshold: number;
  action: 'hold' | 'tag';
}

export type LaterFolders = Record<string, Partial<LaterRule>>;

export function validateLaterFolders(input: unknown): LaterFolders {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error(t('无效请求。'));
  const rules: LaterFolders = Object.create(null);
  for (const [id, entry] of Object.entries(input)) {
    if (!id || !entry || typeof entry !== 'object' || Array.isArray(entry)) throw Error(t('无效请求。'));
    const { threshold, action } = entry;
    if (threshold !== undefined && (!Number.isInteger(threshold) || threshold < 0 || threshold > 1000000))
      throw Error(t('无效请求。'));
    if (action !== undefined && action !== 'hold' && action !== 'tag') throw Error(t('无效请求。'));
    const rule: Partial<LaterRule> = {};
    if (threshold !== undefined) rule.threshold = threshold;
    if (action !== undefined) rule.action = action;
    if (Object.keys(rule).length) rules[id] = rule;
  }
  return { ...rules };
}

export function resolveLaterRule(
  settings: { laterThreshold: number; laterAction: LaterRule['action']; laterFolders: LaterFolders },
  id: string,
  parent: (id: string) => string | null,
): LaterRule {
  let threshold, action;
  const seen = new Set<string>();
  if (Object.keys(settings.laterFolders).length) {
    let key = parent(id);
    while (key && !seen.has(key)) {
      seen.add(key);
      const rule = Object.hasOwn(settings.laterFolders, key) ? settings.laterFolders[key] : undefined;
      threshold ??= rule?.threshold;
      action ??= rule?.action;
      if (threshold !== undefined && action !== undefined) break;
      key = parent(key);
    }
  }
  return { threshold: threshold ?? settings.laterThreshold, action: action ?? settings.laterAction };
}
