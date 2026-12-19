/** 识别旧配置中仅供兼容读取的字段，不直接用于排程。 */
const retired = new Set([
  'prerequisiteReadingDays',
  'masteryReps',
  'priorityRatio',
  'studyMode',
  'fsrsPerCycle',
  'readingPerCycle',
]);
export function isRetiredSetting(key: unknown) {
  return typeof key === 'string' && retired.has(key);
}
/** 旧牌组里仍可能保留已废弃或现在只从全局读取的设置。 */
export function isLegacyDeckSetting(key: string) {
  return isRetiredSetting(key) || ['readingPerDay', 'buryNew', 'buryReview', 'buryLearning'].includes(key);
}
export type LegacyDeckFields = { prerequisiteReadingDays?: number };
export function legacyDeckFields(source: Map<string, unknown>): LegacyDeckFields {
  const days = source.get('prerequisiteReadingDays');
  return typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 36500
    ? { prerequisiteReadingDays: days }
    : {};
}
export function legacyDisplayFields(stored: unknown) {
  if (!stored || typeof stored !== 'object' || !('masteryReps' in stored)) return {};
  const reps = stored.masteryReps;
  return typeof reps === 'number' && Number.isInteger(reps) && reps >= 1 && reps <= 9 ? { masteryReps: reps } : {};
}
