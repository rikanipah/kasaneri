/** 将普通设置、短期步骤与 FSRS 参数收集到当前草稿，牌组只改本组有效值。 */
import type { DeckConfiguration } from '../../core/model';
import { t } from '../../core/i18n';
import type { DailyLimit, DailyLimitKey, StudySettings } from '../../core/settings';

export function collectSettings(
  content: HTMLElement,
  settings: StudySettings,
  deck: DeckConfiguration | null,
  inherit: boolean,
) {
  for (const element of content.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setting]')) {
    const key = element.dataset.setting as keyof StudySettings;
    const value =
      element instanceof HTMLInputElement && element.type === 'checkbox'
        ? element.checked
        : element instanceof HTMLInputElement
          ? element.type === 'text'
            ? element.value
            : Number(element.value)
          : key === 'dayStartHour' || key === 'actualDayStartHour' ? Number(element.value) : element.value;
    if (deck) {
      if (!inherit) Object.assign(deck.effective, { [key]: value });
    } else Object.assign(settings, { [key]: value });
  }
  for (const element of content.querySelectorAll<HTMLSelectElement>('[data-easy-day]')) {
    const key = element.dataset.easyDay;
    const i = Number(element.dataset.weekday);
    if ((key !== 'easyDays' && key !== 'readingEasyDays') || !Number.isInteger(i) || i < 0 || i > 6) continue;
    const target = deck ? deck.effective : settings;
    if (deck && (inherit || key !== 'easyDays')) continue;
    const days = [...(key === 'easyDays' ? target.easyDays : settings.readingEasyDays)];
    days[i] = Number(element.value);
    Object.assign(target, { [key]: days });
  }
  for (const element of content.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-memory]')) {
    if (element.disabled) continue;
    const key = element.dataset.memory as 'learningSteps' | 'relearningSteps' | 'fsrsWeights';
    const target = deck ? deck.effective : settings;
    if (key === 'fsrsWeights') {
      const values = element.value
        .trim()
        .replace(/[\[\]]/g, '')
        .split(/[\s,，]+/)
        .filter(Boolean)
        .map(Number);
      target.fsrsWeights = values;
      continue;
    }

    const steps = element.value
      .trim()
      .replace(/[\[\]]/g, '')
      .split(/[\s,，]+/)
      .filter(Boolean)
      .map(token => {
        const match = token.match(/^([\d.]+)([smhd])?$/i);
        if (!match) return null;
        return match[1] + (match[2] ? match[2].toLowerCase() : 'm');
      })
      .filter((step): step is string => !!step);
    target[key] = steps;
  }
}

export function collectLimits(content: HTMLElement): Partial<Record<DailyLimitKey, DailyLimit | undefined>> {
  const limits: Partial<Record<DailyLimitKey, DailyLimit | undefined>> = {};
  for (const mode of content.querySelectorAll<HTMLSelectElement>('[data-daily-limit]')) {
    const key = mode.dataset.dailyLimit as DailyLimitKey;
    const input = mode.parentElement!.querySelector<HTMLInputElement>('[data-daily-limit-count]')!;
    if (mode.value === 'count' && !input.checkValidity()) throw Error(t('每日上限请输入 0 到 10000 之间的整数。'));
    limits[key] = mode.value === 'inherit' ? undefined : mode.value === 'unlimited' ? null : input.valueAsNumber;
  }
  return limits;
}

/** 运行期间只允许停止或关闭。手填的未保存参数不应被更新后的配置覆盖。 */
export function lockBatchSettings(content: HTMLElement, saved: StudySettings) {
  const settings = structuredClone(saved);
  collectSettings(content, settings, null, false);
  for (const key of ['fsrsVersion', 'fsrsWeights', 'learningSteps', 'relearningSteps'] as const) {
    if (JSON.stringify(settings[key]) !== JSON.stringify(saved[key]))
      throw Error(t('请先保存手动修改的复习参数，再开始层级优化。'));
  }
  const fields = content.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
    'button:enabled:not(.optimization-stop,.preference-close), input:enabled, select:enabled, textarea:enabled',
  );
  for (const field of fields) field.disabled = true;
  return () => {
    for (const field of fields) field.disabled = false;
  };
}
