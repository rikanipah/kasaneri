/** 只更新牌组预设，已有卡片的状态和到期时间不参与参数导入。 */
import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import { t } from '../../core/i18n';
import { isCompatibleFsrsPair, normalizeReviewOverrides } from '../../core/settings';

const readPreset = 'SELECT overrides FROM deck_settings WHERE folder_id=?';
const upsertPreset = `INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)
            ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides,updated_at=excluded.updated_at`;
type AnkiPresetTarget = {
  query(sql: typeof readPreset): Pick<StatementSync, 'get'>;
  query(sql: typeof upsertPreset): Pick<StatementSync, 'run'>;
};

export function applyAnkiParameters(
  repository: AnkiPresetTarget,
  deckId: string,
  config: Record<string, SQLOutputValue> | undefined,
  deckRetention: unknown,
  now: number,
  legacyDefaults = false,
): void {
  const learning = (config?.new as { delays?: number[] } | undefined)?.delays;
  const lapse = config?.lapse as { delays?: number[]; leechFails?: number; leechAction?: number } | undefined;
  const maximum = (config?.rev as { maxIvl?: number } | undefined)?.maxIvl;
  const retention = deckRetention ?? config?.desiredRetention;
  const weights = [config?.fsrsParams6, config?.fsrsParams5].find(value => Array.isArray(value) && value.length);
  const steps = (values?: number[]) =>
    Array.isArray(values) ? values.map(minutes => minutes + 'm') : legacyDefaults ? [] : undefined;
  const overrides = normalizeReviewOverrides({
    desiredRetention: retention != null ? Number(Number(retention).toFixed(4)) : legacyDefaults ? 0.9 : undefined,
    maximumInterval: Number(maximum) || (legacyDefaults ? 36500 : undefined),
    enableShortTerm: legacyDefaults ? false : undefined,
    leechThreshold: lapse?.leechFails ?? (legacyDefaults ? 8 : undefined),
    leechAction: lapse?.leechAction === 1 ? 'tag' : lapse?.leechAction === 0 || legacyDefaults ? 'suspend' : undefined,
    fsrsVersion: weights || legacyDefaults ? 'FSRS-6' : undefined,
    fsrsWeights: weights ?? (legacyDefaults ? [] : undefined),
    learningSteps: steps(learning),
    relearningSteps: steps(lapse?.delays),
  });
  if (!overrides || !Object.keys(overrides).length) return;
  if (overrides.fsrsWeights && !isCompatibleFsrsPair('FSRS-6', overrides.fsrsWeights))
    throw Error(t('FSRS 参数无效。'));
  const stored = repository.query(readPreset).get(deckId)?.overrides;
  const merged = JSON.stringify({ ...JSON.parse(String(stored ?? '{}')), ...overrides });
  if (merged === stored) return;
  repository.query(upsertPreset).run(deckId, merged, now);
}
