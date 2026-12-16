/** 实验性新卡估算。用各模型原生调度及遗忘曲线比较每个目标下的年评价数与平均记忆存量之比。 */
import { Rating } from 'ts-fsrs';
import { t } from '../../core/i18n';
import { isCompatibleFsrsPair, type ReviewSettings } from '../../core/settings';
import { DeckSchedulerPool, type FsrsScheduler, type ExtendedSchedulerCard } from '../deck-scheduler';

const horizonDays = 365;
const samples = 64;

// 每个目标使用相同的确定性随机序列。按复习轮次扰动分层抽样，避免某个目标偶然抽到更容易的卡。
function draw(sample: number, step: number) {
  let hash = Math.imul(step + 1, 0x9e3779b1);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  const slot = (sample * (hash | 1) + (hash >>> 16)) & (samples - 1);
  return (slot + 0.5) / samples;
}

function cost(scheduler: FsrsScheduler, version: ReviewSettings['fsrsVersion']) {
  let stored = 0;
  let reviews = 0;
  // 合成时间轴上的一天是一格，按 UTC 构造虚拟时刻，与真实日期和时区无关。
  const at = (day: number) => new Date(Date.UTC(2024, 0, 1 + day, 12));
  for (let n = 0; n < samples; n++) {
    const now = at(0);
    let card = scheduler.review({
      card: scheduler.newCard({ now }) as ExtendedSchedulerCard,
      grade: Rating.Good,
      now,
    }).card;
    reviews++;
    for (let day = 0, step = 0; day < horizonDays; step++) {
      if (version === 'FSRS-7' && (!('stabilityFast' in card) || !Number.isFinite(card.stabilityFast)))
        throw Error(t('FSRS 参数无效。'));
      const length = Math.min(horizonDays - day, Math.max(1, Math.round(card.scheduledDays)));
      if (!Number.isFinite(length)) throw Error(t('FSRS 参数无效。'));
      let recall = 0;
      for (let i = 1; i <= length; i++) {
        recall = scheduler.model.forgettingCurve(card as ExtendedSchedulerCard, i);
        if (!Number.isFinite(recall) || recall < 0 || recall > 1) throw Error(t('FSRS 参数无效。'));
        stored += recall;
      }
      day += length;
      if (day >= horizonDays) break;
      const grade = draw(n, step) < recall ? Rating.Good : Rating.Again;
      card = scheduler.review({ card: card as ExtendedSchedulerCard, grade, now: at(day) }).card;
      reviews++;
    }
  }
  return (reviews * horizonDays) / stored;
}

export async function estimateMinimumRetention(profile: ReviewSettings) {
  const version = profile.fsrsVersion;
  const weights = profile.fsrsWeights;
  const base = { version, horizonDays, samples, source: weights?.length ? ('custom' as const) : ('default' as const) };
  const unavailable = (reason: string) => ({ ...base, recommendedRetention: null, minWorkloadIndex: null, reason });
  if (!['FSRS-6', 'FSRS-7'].includes(version)) return unavailable(t('FSRS 模型无效。'));
  if (!Array.isArray(weights) || !isCompatibleFsrsPair(version, weights) || !weights.every(Number.isFinite))
    return unavailable(t('FSRS 参数无效。'));
  let minWorkloadIndex = Infinity;
  let recommendedRetention = 0;
  try {
    for (let pct = 70; pct <= 97; pct++) {
      const desiredRetention = pct / 100;
      const scheduler = await DeckSchedulerPool.createScheduler({
        ...profile,
        desiredRetention,
        enableShortTerm: false,
      });
      const index = cost(scheduler, version);
      if (!Number.isFinite(index) || index <= 0) return unavailable(t('FSRS 参数无效。'));
      if (index < minWorkloadIndex) {
        recommendedRetention = desiredRetention;
        minWorkloadIndex = index;
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  } catch {
    return unavailable(t('FSRS 参数无效。'));
  }
  return { ...base, recommendedRetention, minWorkloadIndex };
}
