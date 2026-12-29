import { cutoffLabel } from '../../core/day-cutoff';
import { t } from '../../core/i18n';

/** 同步设置的中文名，顺序与 SYNC_SETTING_KEYS 对应。 */
export const SYNC_SETTING_LABELS: Record<string, string> = {
  desiredRetention: '目标记忆率',
  maximumInterval: '最长复习间隔（天）',
  enableShortTerm: '启用短期学习步骤',
  fsrsVersion: 'FSRS 模型',
  fsrsWeights: 'FSRS 参数',
  learningSteps: '初学间隔',
  relearningSteps: '重学间隔',
  laterThreshold: '稍后累计阈值',
  laterAction: '达到稍后阈值时',
  laterFolders: '文件夹待办设置',
  leechThreshold: 'leech 阈值',
  leechAction: 'leech 处理',
  buryNew: '搁置新卡阶段的直接先修父卡至下一学习日',
  buryReview: '搁置复习阶段的直接先修父卡至下一学习日',
  buryLearning: '搁置学习中的直接先修父卡至下一学习日',
  prerequisiteReviewDays: '记忆先修间隔（天）',
  newPerDay: '每天最多新卡',
  reviewPerDay: '每天最多复习',
  readingPerDay: '每天最多待办',
  dayStartHour: '待办和记忆的学习日',
  actualDayStartHour: '实际日开始时间（时）',
  readingInitialDays: '首次阅读间隔（天）',
  readingLaterDays: '「稍后」固定延期（天）',
  readingPendingDays: '处理后待评价初始间隔（天）',
  newCardWaitDays: '新卡片首次推送等待时间（天）',
  newCardSortBaseDays: '新卡片排序基准间隔（天）',
  defaultPriority: '默认优先级（1 高，9 低）',
  learnAheadMinutes: '学习提前限制（分钟，0 关闭）',
  newReviewOrder: '新学/复习的先后顺序',
  newOrder: '新卡片插入位置',
  reviewOrder: '复习卡片排列顺序',
  newCardsIgnoreReviewLimit: '新卡不受复习上限影响',
  newCardGatherOrder: '新卡收集顺序',
  learningStepFuzz: '学习步抖动',
  directoryDispersion: '按目录分散出卡',
  easyDays: '复习轻松日',
  shareEasyDays: '待办与复习保持一致',
  readingEasyDays: '待办轻松日',
  readingFuzz: '待办间隔抖动',
  loadBalance: '启用负载均衡',
  reviewFuzz: '复习间隔抖动',
  interdayLearningMix: '跨日学习与复习的混合',
};

export function formatSyncedSettingValue(value: unknown, key?: string): string {
  if ((key === 'dayStartHour' || key === 'actualDayStartHour') && typeof value === 'number') return cutoffLabel(value);
  if (value === null) return t('不限');
  if (typeof value === 'boolean') return value ? t('开启') : t('关闭');
  if (Array.isArray(value)) return value.length ? value.join(', ') : t('（默认）');
  return String(value);
}
