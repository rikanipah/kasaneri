/* Pre-upgrade configuration compatibility. Never use these values for scheduling. */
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
