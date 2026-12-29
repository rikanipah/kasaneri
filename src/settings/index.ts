/** 定义默认设置、快捷键和参数校验规则。 */
import { validateLaterFolders, type LaterFolders, type LaterRule } from './later';
export { resolveLaterRule, type LaterRule } from './later';
import { legacyDeckFields, type LegacyDeckFields } from './legacy';
export { isLegacyDeckSetting, legacyDisplayFields } from './legacy';
import { validStudyDate } from '../core/study-day';
import { t } from '../core/i18n';
export type DailyLimit = number | null;
export const DAILY_LIMIT_KEYS = ['newPerDay', 'reviewPerDay', 'readingPerDay'] as const;
export type DailyLimitKey = (typeof DAILY_LIMIT_KEYS)[number];
export const TRASH_RETENTION_RANGE = [7, 3650] as const;

export interface StudySettings {
  desiredRetention: number;
  maximumInterval: number;
  enableShortTerm: boolean;
  showHardRating: boolean;
  showEasyRating: boolean;
  fsrsVersion: 'FSRS-6' | 'FSRS-7';
  fsrsWeights: number[];
  learningSteps: string[];
  relearningSteps: string[];
  leechThreshold: number;
  leechAction: 'suspend' | 'tag';

  readingInitialDays: number;
  readingLaterDays: number;
  laterThreshold: number;
  laterAction: LaterRule['action'];
  laterFolders: LaterFolders;
  readingPendingDays: number;
  newCardWaitDays: number;
  newCardSortBaseDays: number;

  newPerDay: DailyLimit;
  reviewPerDay: DailyLimit;
  readingPerDay: DailyLimit;

  newReviewOrder: 'mixed' | 'newFirst' | 'reviewFirst';

  newOrder: 'position' | 'random';
  reviewOrder:
    | 'forgetting'
    | 'due'
    | 'dueThenDeck'
    | 'deckThenDue'
    | 'intervals'
    | 'intervalsDesc'
    | 'ease'
    | 'easeDesc'
    | 'retrievability'
    | 'retrievabilityDesc'
    | 'relative'
    | 'random'
    | 'added'
    | 'addedDesc';

  buryNew: boolean;
  buryReview: boolean;
  buryLearning: boolean;

  rescheduleOnChange: boolean;

  prerequisiteReviewDays: number;

  dayStartHour: number;
  actualDayStartHour: number;
  trashRetentionDays: number;
  defaultPriority: number;

  learnAheadMinutes: number;

  newCardsIgnoreReviewLimit: boolean;

  newCardGatherOrder: 'position' | 'deck' | 'deckThenRandom' | 'lowest' | 'highest' | 'random';

  learningStepFuzz: boolean;

  directoryDispersion: boolean;

  loadBalance: boolean;

  easyDays: [number, number, number, number, number, number, number];
  readingEasyDays: [number, number, number, number, number, number, number];
  shareEasyDays: boolean;
  readingFuzz: boolean;

  ignoreRevlogsBefore: string;

  reviewFuzz: boolean;

  interdayLearningMix: 'mixed' | 'after' | 'before';

  todayExtraNew: number;

  todayExtraReview: number;

  todayExtraDay: number;
  fontSize: number;
  fontFamily: string;
  letterSpacing: number;
  theme: 'dark' | 'light' | 'system';
  audioAutoplay: boolean;
  confirmDelete: boolean;
  confirmZoneDelete: boolean;
  confirmTodoReset: boolean;
  confirmBatchTodoReset: boolean;
  customCss: string;

  defaultFolderName: string;
  defaultTodoEnabled: boolean;
  defaultReviewEnabled: boolean;
  defaultSystemEnabled: boolean;
}
export const DEFAULT_SETTINGS: StudySettings = {
  desiredRetention: 0.9,
  maximumInterval: 36500,
  enableShortTerm: true,
  showHardRating: false,
  showEasyRating: false,
  fsrsVersion: 'FSRS-6',
  fsrsWeights: [],
  learningSteps: ['1m', '10m'],
  relearningSteps: ['10m'],
  leechThreshold: 8,
  leechAction: 'suspend',
  readingInitialDays: 1,
  readingLaterDays: 1,
  laterThreshold: 8,
  laterAction: 'hold',
  laterFolders: {},
  readingPendingDays: 1,
  newCardWaitDays: 0,
  newCardSortBaseDays: 1,
  newPerDay: null,
  reviewPerDay: null,
  readingPerDay: null,
  newReviewOrder: 'mixed',
  newOrder: 'position',
  reviewOrder: 'forgetting',
  buryNew: true,
  buryReview: true,
  buryLearning: true,
  rescheduleOnChange: false,
  prerequisiteReviewDays: 4,
  dayStartHour: 4,
  actualDayStartHour: 0,
  trashRetentionDays: TRASH_RETENTION_RANGE[0],
  defaultPriority: 5,
  learnAheadMinutes: 20,
  newCardsIgnoreReviewLimit: false,
  newCardGatherOrder: 'position',
  learningStepFuzz: true,
  directoryDispersion: true,
  loadBalance: true,
  easyDays: [1, 1, 1, 1, 1, 1, 1],
  readingEasyDays: [1, 1, 1, 1, 1, 1, 1],
  shareEasyDays: true,
  readingFuzz: false,
  ignoreRevlogsBefore: '',
  reviewFuzz: true,
  interdayLearningMix: 'mixed',
  todayExtraNew: 0,
  todayExtraReview: 0,
  todayExtraDay: 0,
  fontSize: 22,
  fontFamily: '',
  letterSpacing: 0,
  theme: 'dark',
  audioAutoplay: false,
  confirmDelete: false,
  confirmZoneDelete: true,
  confirmTodoReset: true,
  confirmBatchTodoReset: true,
  customCss: '',
  defaultFolderName: '默认',
  defaultTodoEnabled: true,
  defaultReviewEnabled: true,
  defaultSystemEnabled: true,
};
export const REVIEW_KEYS = [
  'desiredRetention',
  'maximumInterval',
  'enableShortTerm',
  'fsrsVersion',
  'fsrsWeights',
  'learningSteps',
  'relearningSteps',
  'easyDays',
  'ignoreRevlogsBefore',
  'leechThreshold',
  'leechAction',
  'prerequisiteReviewDays',
  ...DAILY_LIMIT_KEYS,
] as const;
export type ReviewSettings = Pick<StudySettings, (typeof REVIEW_KEYS)[number]> & LegacyDeckFields;
function assignSetting<T, K extends keyof T>(target: T, key: K, val: T[K]): void {
  target[key] = val;
}
export function reviewSettings(value: StudySettings): ReviewSettings {
  const out = {} as ReviewSettings;
  for (const key of REVIEW_KEYS) assignSetting(out, key, value[key]);
  return out;
}
export function normalizeReviewOverrides(input: unknown, legacy = false): Partial<ReviewSettings> | null {
  if (input === null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error(t('牌组复习设置无效。'));
  const source = new Map(Object.entries(input));
  if (!legacy) source.delete('readingPerDay');
  const chosen = Object.fromEntries(
    REVIEW_KEYS.filter(key => source.get(key) !== undefined).map(key => [key, source.get(key)]),
  );
  const valid = reviewSettings(normalizeSettings({ ...DEFAULT_SETTINGS, ...chosen }));
  const result: Partial<ReviewSettings> = legacy ? legacyDeckFields(source) : {};
  for (const key of REVIEW_KEYS) if (source.get(key) !== undefined) assignSetting(result, key, valid[key]);
  const fsrsVersion = source.get('fsrsVersion'),
    fsrsWeights = source.get('fsrsWeights');
  if (fsrsVersion !== undefined) {
    if (!['FSRS-6', 'FSRS-7'].includes(String(fsrsVersion))) throw Error(t('FSRS 模型版本无效。'));
    result.fsrsVersion = fsrsVersion as ReviewSettings['fsrsVersion'];
  }
  if (fsrsWeights !== undefined) {
    if (
      !Array.isArray(fsrsWeights) ||
      fsrsWeights.length > 64 ||
      fsrsWeights.some(value => typeof value !== 'number' || !Number.isFinite(value))
    )
      throw Error(t('FSRS 参数无效。'));
    result.fsrsWeights = fsrsWeights;
  }
  for (const key of ['learningSteps', 'relearningSteps'] as const) {
    const value = source.get(key);
    if (value === undefined) continue;
    if (
      !Array.isArray(value) ||
      value.length > 20 ||
      value.some(step => typeof step !== 'string' || !/^\d+(?:\.\d+)?[smhd]$/.test(step))
    )
      throw Error(t('学习步骤无效。'));
    result[key] = value;
  }
  return result;
}
export {
  canonicalShortcut,
  COMMANDS,
  DEFAULT_SHORTCUTS,
  normalizeShortcuts,
  shortcutFromEvent,
  type CommandId,
  type Shortcuts,
} from './shortcuts';
export * from './highlight-zones';
export function normalizeSettings(input: unknown): StudySettings {
  const defaults = { ...DEFAULT_SETTINGS, defaultFolderName: t(DEFAULT_SETTINGS.defaultFolderName) };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return defaults;
  const value = { ...defaults, ...input } as StudySettings;
  type NumKey = { [K in keyof StudySettings]: StudySettings[K] extends number | null ? K : never }[keyof StudySettings];
  const number = (key: NumKey, min: number, max: number, integer = false) => {
    const raw = Number(value[key]);
    if (!Number.isFinite(raw) || raw < min || raw > max) throw Error(t('设置数值超出范围：{0}', key));
    assignSetting(value, key, integer ? Math.round(raw) : raw);
  };
  const rules: Array<[NumKey, number, number, boolean?]> = [
    ['desiredRetention', 0.7, 0.99],
    ['maximumInterval', 1, 36500, true],
    ['readingInitialDays', 0, 3650],
    ['readingLaterDays', 0, 36500, true],
    ['readingPendingDays', 1, 3650, true],
    ['newCardWaitDays', 0, 3650, true],
    ['newCardSortBaseDays', 1, 36500, true],
    ['defaultPriority', 1, 10, true],
    ['learnAheadMinutes', 0, 1440, true],
    ['trashRetentionDays', ...TRASH_RETENTION_RANGE, true],
    ['fontSize', 10, 48, true],
    ['letterSpacing', -1, 10],
    ['laterThreshold', 0, 1000000, true],
    ['leechThreshold', 0, 1000000, true],
  ];
  if (!Number.isInteger(value.readingPendingDays)) throw Error(t('设置数值超出范围：{0}', 'readingPendingDays'));
  for (const [k, min, max, int] of rules) number(k, min, max, int);
  if (value.readingLaterDays === 0) value.readingLaterDays = 1;
  for (const key of DAILY_LIMIT_KEYS) if (value[key] !== null) number(key, 0, 10000, true);
  value.laterFolders = validateLaterFolders(value.laterFolders);
  if (!['hold', 'tag'].includes(value.laterAction)) throw Error(t('无效请求。'));
  if (!['suspend', 'tag'].includes(value.leechAction)) throw Error(t('难记卡片处理方式无效。'));
  if (typeof value.enableShortTerm !== 'boolean') throw Error(t('学习步骤设置无效。'));
  if (typeof value.confirmDelete !== 'boolean' || typeof value.confirmZoneDelete !== 'boolean')
    throw Error(t('删除确认设置无效。'));
  if (typeof value.confirmTodoReset !== 'boolean' || typeof value.confirmBatchTodoReset !== 'boolean')
    throw Error(t('待办重置确认设置无效。'));
  for (const key of ['buryNew', 'buryReview', 'buryLearning'] as const)
    if (typeof value[key] !== 'boolean') throw Error(t('搁置设置无效。'));
  if (typeof value.rescheduleOnChange !== 'boolean') throw Error(t('重新排程设置无效。'));
  number('prerequisiteReviewDays', 1, 36500, true);
  number('dayStartHour', 0, 23, true);
  number('actualDayStartHour', 0, 23, true);
  if (typeof value.showHardRating !== 'boolean' || typeof value.showEasyRating !== 'boolean')
    throw Error(t('回答按钮设置无效。'));
  if (typeof value.audioAutoplay !== 'boolean') throw Error(t('音频自动播放设置无效。'));
  if (typeof value.newCardsIgnoreReviewLimit !== 'boolean') throw Error(t('新卡不受复习上限影响设置无效。'));
  if (!['position', 'deck', 'deckThenRandom', 'lowest', 'highest', 'random'].includes(value.newCardGatherOrder))
    throw Error(t('新卡收集顺序设置无效。'));
  if (typeof value.learningStepFuzz !== 'boolean') throw Error(t('学习步抖动设置无效。'));
  if (typeof value.directoryDispersion !== 'boolean') throw Error(t('目录分散设置无效。'));
  if (typeof value.loadBalance !== 'boolean') throw Error(t('负载均衡设置无效。'));
  if (typeof value.reviewFuzz !== 'boolean') throw Error(t('复习间隔抖动设置无效。'));
  for (const key of ['readingFuzz', 'shareEasyDays'] as const)
    if (typeof value[key] !== 'boolean') throw Error(t('设置数值超出范围：{0}', key));
  if (!['mixed', 'after', 'before'].includes(value.interdayLearningMix)) throw Error(t('跨日学习混合方式无效。'));
  number('todayExtraNew', 0, 9999, true);
  number('todayExtraReview', 0, 9999, true);
  if (!['FSRS-6', 'FSRS-7'].includes(value.fsrsVersion)) throw Error(t('FSRS 模型无效。'));
  if (
    !Array.isArray(value.fsrsWeights) ||
    value.fsrsWeights.length > 64 ||
    value.fsrsWeights.some(n => typeof n !== 'number' || !Number.isFinite(n))
  )
    throw Error(t('FSRS 参数无效。'));
  for (const key of ['learningSteps', 'relearningSteps'] as const)
    if (
      !Array.isArray(value[key]) ||
      value[key].length > 20 ||
      value[key].some(step => typeof step !== 'string' || !/^\d+(?:\.\d+)?[smhd]$/.test(step))
    )
      throw Error(t('学习步骤无效。'));
  for (const key of ['easyDays', 'readingEasyDays'] as const) {
    const days = value[key];
    value[key] =
      !Array.isArray(days) || days.length !== 7
        ? [...DEFAULT_SETTINGS[key]]
        : (Array.from(days, v => {
            const n = Number(v);
            return Number.isFinite(n) ? Math.min(1, Math.max(0.0001, n)) : 1;
          }) as StudySettings['easyDays']);
  }
  if (typeof value.ignoreRevlogsBefore !== 'string') {
    value.ignoreRevlogsBefore = '';
  } else {
    const trimmed = value.ignoreRevlogsBefore.trim();
    value.ignoreRevlogsBefore = validStudyDate(trimmed) ? trimmed : '';
  }
  if (!['mixed', 'newFirst', 'reviewFirst'].includes(value.newReviewOrder)) throw Error(t('新卡与复习顺序无效。'));
  if (!['position', 'random'].includes(value.newOrder)) throw Error(t('新卡插入位置无效。'));
  if (
    !'forgetting,due,dueThenDeck,deckThenDue,intervals,intervalsDesc,ease,easeDesc,retrievability,retrievabilityDesc,relative,random,added,addedDesc'
      .split(',')
      .includes(value.reviewOrder)
  )
    throw Error(t('复习排列顺序无效。'));
  if (value.theme !== 'light' && value.theme !== 'system') value.theme = 'dark';
  if (typeof value.fontFamily !== 'string' || value.fontFamily.length > 160 || /[\r\n]/.test(value.fontFamily))
    throw Error(t('正文字体无效。'));
  value.fontFamily = value.fontFamily.trim();
  if (typeof value.customCss !== 'string') throw Error(t('自定义样式无效。'));
  value.customCss = value.customCss.slice(0, 20000);
  // 保留历史字段的读取兼容性，但旧配置不再拥有修改内置目录的权限。
  value.defaultFolderName = defaults.defaultFolderName;
  for (const key of ['defaultTodoEnabled', 'defaultReviewEnabled', 'defaultSystemEnabled'] as const) value[key] = true;
  const out = { ...defaults };
  for (const key of Object.keys(DEFAULT_SETTINGS) as Array<keyof StudySettings>) assignSetting(out, key, value[key]);
  return out;
}

// 全局默认设置按字段同步。新布局的牌组覆盖另行交换，界面偏好与仅今日额度留在本机。
const syncKeys = [
  ...REVIEW_KEYS,
  'dayStartHour',
  'actualDayStartHour',
  'readingInitialDays',
  'readingLaterDays',
  'laterThreshold',
  'laterAction',
  'laterFolders',
  'readingPendingDays',
  'readingEasyDays',
  'shareEasyDays',
  'readingFuzz',
  'newCardWaitDays',
  'newCardSortBaseDays',
  'defaultPriority',
  'learnAheadMinutes',
  'newReviewOrder',
  'newOrder',
  'reviewOrder',
  'newCardsIgnoreReviewLimit',
  'newCardGatherOrder',
  'learningStepFuzz',
  'directoryDispersion',
  'loadBalance',
  'reviewFuzz',
  'interdayLearningMix',
  'defaultTodoEnabled',
  'defaultReviewEnabled',
  'defaultSystemEnabled',
] as const satisfies readonly (keyof StudySettings)[];
export const SYNC_SETTING_KEYS = [...new Set(syncKeys)] as const;
export function isCompatibleFsrsPair(version: StudySettings['fsrsVersion'], weights: number[]): boolean {
  if (!Array.isArray(weights) || weights.length === 0) return true;
  if (version === 'FSRS-6') return weights.length === 17 || weights.length === 19 || weights.length === 21;
  if (version === 'FSRS-7') return weights.length === 34;
  return false;
}
