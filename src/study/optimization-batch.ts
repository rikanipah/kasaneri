/** 一键层级优化的逐组训练、断点复核和提交。开启改参重排时先整批预览。 */
import { DeckProfiles } from '../folders/decks';
import { createHash, randomUUID } from 'node:crypto';
import type { OptimizationDraftInput, OptimizationBatchState, TrainingControl } from '../core/optimization-batch';
import { t } from '../core/i18n';
import type { OptimizeResult } from '../core/model';
import type { ReviewSettings, StudySettings } from '../core/settings';
import { dayStartMs, studyHistoryCutoff } from '../core/study-day';
import {
  listOptimizationDecks,
  MIN_OPTIMIZATION_REVIEWS,
  optimizationFingerprint,
  optimizationGlobalSummary,
  optimizeParameters,
} from './analytics';
import { batchScheduleDigest, optimizationStamp } from './store';
import type { StudyService } from './study';

type GroupResult = OptimizationBatchState['results'][number];
type Result = Omit<GroupResult, 'status'> & { status: GroupResult['status'] | 'staged' };
type Candidate = Pick<ReviewSettings, 'fsrsWeights' | 'fsrsVersion'>;
type Item = {
  folderId: string | null;
  title: string;
  count: number;
  prior?: { fingerprint: string; result: Result; candidate?: Candidate };
};
type Schedule = Awaited<ReturnType<StudyService['planBatch']>>;
type Progress = {
  phase: 'preview' | 'saving';
  completed: number;
  day: number;
  digest: string;
  inputs: string;
  summary: Schedule['summary'];
};
type Job = { token: string; items: Item[]; cursor: number; plan?: Progress; done?: boolean };
const planKey = 'optimizationPlanV1';
const expired = () => Error(t('预览已失效，请重新预览。'));
type SettingsReader<K extends keyof StudySettings> = {
  readonly config: () => { readonly settings: Readonly<Pick<StudySettings, K>> };
};
type ProfileReader<K extends keyof StudySettings = keyof StudySettings> = SettingsReader<K> &
  Readonly<Pick<StudyService, 'deckConfig'>>;
type JobReader = {
  readonly repository: { readonly getSetting: (key: 'optimizationDraftV1' | 'optimizationBatchV1') => unknown };
};
type BaselineReader = ProfileReader & { readonly repository: ConstructorParameters<typeof DeckProfiles>[0] };
type MatchReader = BaselineReader & { readonly repository: Parameters<typeof optimizationFingerprint>[0] };

const studyDay = (study: SettingsReader<'dayStartHour'>) =>
  dayStartMs(Date.now(), study.config().settings.dayStartHour);
function planDigest(job: Job, schedule: Schedule) {
  const inputs = job.items.map(item => [item.folderId, item.prior?.candidate]);
  return createHash('sha256').update(JSON.stringify(inputs)).update(JSON.stringify(schedule)).digest('hex');
}

const jobKey = (draft: boolean) => (draft ? 'optimizationDraftV1' : 'optimizationBatchV1');
const lastStep = new WeakMap<StudyService, { token: string; stamp: string }>();
const stale = () => Error(t('训练期间牌组的 FSRS 设置已更新，请重新优化。'));

function read(study: JobReader, draft: boolean): Job {
  const job = study.repository.getSetting(jobKey(draft)) as Job | null;
  if (!job) return { token: '', items: [], cursor: 0 };
  if (
    typeof job.token !== 'string' ||
    !Array.isArray(job.items) ||
    !Number.isInteger(job.cursor) ||
    job.cursor < 0 ||
    job.cursor > job.items.length
  )
    throw stale();
  return job;
}

function view(study: SettingsReader<'rescheduleOnChange'>, job: Job, draft: boolean) {
  // 训练已结束且没有可采用的参数时，直接展示逐组结果，不生成空的重排预览。
  const finished = job.cursor === job.items.length;
  const needsPreview = draft && finished && job.items.some(item => item.prior?.candidate);
  return {
    token: job.token,
    enabled: draft === study.config().settings.rescheduleOnChange,
    phase:
      job.plan?.phase ??
      (job.done ? 'done' : !job.items.length ? 'idle' : !finished ? 'running' : needsPreview ? 'ready' : 'done'),
    ...(job.plan ? { completed: job.plan.completed, summary: job.plan.summary } : {}),
    ...(job.done ? { completed: job.items.length } : {}),
    total: job.items.length,
    results: job.items.slice(0, job.cursor).map(item => item.prior!.result),
    nextTitle: job.items[job.plan?.completed ?? job.cursor]?.title ?? '',
  };
}

type ScopeReader = ProfileReader<'dayStartHour' | 'ignoreRevlogsBefore'> & {
  readonly repository: Parameters<typeof listOptimizationDecks>[0] & Parameters<typeof optimizationGlobalSummary>[0];
};

export function optimizationScope(study: ScopeReader): Item[] {
  const settings = study.config().settings;
  const decks = listOptimizationDecks(study.repository, id =>
    studyHistoryCutoff(study.deckConfig(id).effective.ignoreRevlogsBefore, settings.dayStartHour),
  );
  const global = optimizationGlobalSummary(
    study.repository,
    studyHistoryCutoff(settings.ignoreRevlogsBefore, settings.dayStartHour),
  );
  return decks.length || global.count >= MIN_OPTIMIZATION_REVIEWS ? [global, ...decks] : [];
}

function inputFor(
  study: ProfileReader<(keyof ReviewSettings & keyof StudySettings) | 'dayStartHour'>,
  id: string | null,
  effective?: ReviewSettings,
) {
  const settings = study.config().settings;
  const profile = effective ?? (id ? study.deckConfig(id).effective : settings);
  return {
    folderId: id,
    modelVersion: profile.fsrsVersion,
    ignoreRevlogsBefore: profile.ignoreRevlogsBefore,
    nextDayStartsAt: settings.dayStartHour,
    timezone: 'UTC',
    enableShortTerm: profile.enableShortTerm,
    currentWeights: profile.fsrsWeights,
    comparisonProfile: profile,
  };
}

function reasonFor(result: OptimizeResult): string {
  const health = result.assessment?.healthStatus;
  if (health === 'failed') return t('健康检查未通过，批量自动跳过');
  if (health === 'error') return t('健康检查报错，已跳过');
  if (result.assessment?.eligibility !== 'adoptable') return t('同批拟合未改善或无法比较，已跳过');
  if (health === 'skipped-low-samples') return t('样本不足，未进行健康检查');
  if (health === 'unsupported-model') return t('当前模型暂不支持健康检查');
  return t('健康检查通过');
}

// 本次训练仅能看到已通过复核的前缀。跳过组不增加覆盖，保留既有的本地配置。
function baseline(study: BaselineReader, job: Job, index: number, draft: boolean) {
  const id = job.items[index].folderId;
  if (!draft || !id) return inputFor(study, id);
  const profiles = new DeckProfiles(study.repository, study.config().settings);
  for (let i = 0; i < index; i++) {
    const { folderId, prior } = job.items[i];
    if (prior?.candidate) profiles.stageOverrides(folderId, prior.candidate);
  }
  return inputFor(study, id, profiles.resolve(id));
}

function matchesItem(study: MatchReader, item: Item, effective?: ReviewSettings) {
  return Boolean(
    item.prior &&
      item.prior.result.status !== 'failed' &&
      item.prior.fingerprint === optimizationFingerprint(study.repository, inputFor(study, item.folderId, effective)),
  );
}

/** 按顺序累积前缀候选并逐组核对指纹，将批量恢复与作用域校验由平方级降至线性。 */
function createPrefixMatcher(study: MatchReader, draft: boolean) {
  const profiles = draft ? new DeckProfiles(study.repository, study.config().settings) : null;
  const advance = (item: Item) => {
    if (profiles && item.prior?.candidate) profiles.stageOverrides(item.folderId, item.prior.candidate);
  };
  return {
    advance,
    matchAndAdvance(item: Item): boolean {
      const effective = profiles && item.folderId ? profiles.resolve(item.folderId) : undefined;
      if (!matchesItem(study, item, effective)) return false;
      advance(item);
      return true;
    },
  };
}

// 只复用连续前缀。其余旧结果等上级参数正式提交后，按当时的继承关系逐组复核。
function rebuild(study: ScopeReader & MatchReader, job: Job, resume: boolean, draft: boolean) {
  const previous = new Map(job.items.map(item => [item.folderId, item.prior]));
  job.items = optimizationScope(study);
  job.cursor = 0;
  if (!job.items.length) throw Error(t('没有复习记录达到训练要求的牌组。'));
  if (!resume) return;
  for (const item of job.items) {
    item.prior = previous.get(item.folderId);
    if (item.prior) item.prior.result.title = item.title;
  }
  const matcher = createPrefixMatcher(study, draft);
  while (job.cursor < job.items.length && matcher.matchAndAdvance(job.items[job.cursor])) job.cursor++;
}

export type OptimizationReaders = {
  day: Parameters<typeof studyDay>[0];
  job: Parameters<typeof read>[0];
  view: Parameters<typeof view>[0];
  input: Parameters<typeof inputFor>[0];
  baseline: Parameters<typeof baseline>[0];
  match: Parameters<typeof matchesItem>[0];
  rebuild: Parameters<typeof rebuild>[0];
};

export async function runOptimizationBatch(
  study: StudyService,
  input: OptimizationDraftInput,
  draft: boolean,
  control?: TrainingControl,
) {
  const db = study.repository;
  const job = read(study, draft);
  const state = view(study, job, draft);
  if (input.action === 'status') return state;
  if (input.token !== job.token || (!state.enabled && input.action !== 'discard')) throw stale();
  const stamp = optimizationStamp(db);
  const verify = () => {
    if (
      stamp !== optimizationStamp(db) ||
      read(study, draft).token !== input.token ||
      (input.action !== 'discard' && study.config().settings.rescheduleOnChange !== draft)
    )
      throw stale();
  };
  const persist = () => {
    job.token = randomUUID();
    db.setSetting(jobKey(draft), job);
    // 写锁内记录版本，回滚时新令牌与数据库不匹配，无法被后续请求复用。
    lastStep.set(study, { token: job.token, stamp: optimizationStamp(db) });
  };
  const checkDay = (day: number) => {
    verify();
    if (day !== studyDay(study)) throw expired();
  };
  const checkScope = () => {
    const scope = optimizationScope(study);
    if (
      scope.length !== job.items.length ||
      scope.some((entry, i) => entry.folderId !== job.items[i].folderId || entry.count !== job.items[i].count)
    )
      throw stale();
    const matcher = createPrefixMatcher(study, draft);
    for (const item of job.items.slice(0, job.cursor)) {
      if (item.prior?.result.status === 'failed') {
        matcher.advance(item);
        continue;
      }
      if (!matcher.matchAndAdvance(item)) throw stale();
    }
  };
  if (draft && input.action === 'preview') {
    if (state.phase !== 'ready') throw expired();
    const day = studyDay(study);
    checkScope();
    const candidates = job.items.flatMap(({ folderId, prior }) =>
      prior?.candidate ? [{ folderId, ...prior.candidate }] : [],
    );
    const schedule = await study.planBatch(candidates);
    const owners = new Map(schedule.owners.map(row => [row.deckId, row.folderId]));
    const ids = new Set(candidates.map(c => c.folderId));
    if (
      schedule.changes.some(row => !owners.has(row.deckId) || !ids.has(owners.get(row.deckId)!)) ||
      new Set(schedule.changes.map(row => row.id)).size !== schedule.changes.length
    )
      throw expired();
    db.transaction(() => {
      checkDay(day);
      job.plan = {
        phase: 'preview',
        completed: 0,
        day,
        summary: schedule.summary,
        digest: planDigest(job, schedule),
        inputs: batchScheduleDigest(db),
      };
      db.setSetting(planKey, schedule);
      persist();
    });
    return view(study, job, draft);
  }
  const plan = job.plan;
  if (input.action === 'restart') {
    if (!draft || plan?.phase !== 'saving') throw expired();
    db.transaction(() => {
      verify();
      job.items = [];
      job.cursor = 0;
      job.plan = undefined;
      db.setSetting(planKey, null);
      persist();
    });
    return view(study, job, draft);
  }
  if (draft && plan) {
    const schedule = db.getSetting(planKey) as Schedule | null;
    const valid = () =>
      schedule &&
      plan.day === studyDay(study) &&
      plan.digest === planDigest(job, schedule) &&
      plan.inputs === batchScheduleDigest(db);
    if (input.action === 'confirm' && plan.phase === 'preview') {
      db.transaction(() => {
        checkDay(plan.day);
        if (!valid()) throw expired();
        plan.phase = 'saving';
        persist();
      });
      return view(study, job, draft);
    }
    if (input.action === 'resume' && plan.phase === 'saving' && valid()) {
      db.transaction(() => {
        checkDay(plan.day);
        persist();
      });
      return view(study, job, draft);
    }
    if (input.action === 'step' && plan.phase === 'saving') {
      if (control && Atomics.compareExchange(control.flag, 0, 0, 2) === 1) return state;
      if (!valid() || !schedule) throw expired();
      const item = job.items[plan.completed];
      const prior = item?.prior;
      if (!prior) throw expired();
      const checkpoint = () => {
        plan.completed++;
        if (prior.candidate) {
          prior.result.status = 'applied';
          // 已提交的组恢复时用其自身新权重作为比较基线，不再重复训练。
          const profile = baseline(study, job, plan.completed - 1, true).comparisonProfile;
          prior.fingerprint = optimizationFingerprint(
            db,
            inputFor(study, item.folderId, { ...profile, ...prior.candidate }),
          );
        }
        if (plan.completed === job.items.length) {
          job.plan = undefined;
          job.done = true;
          db.setSetting(planKey, null);
        } else if (prior.candidate) plan.inputs = batchScheduleDigest(db);
        persist();
      };
      if (prior.candidate) {
        const decks = new Set(schedule.owners.filter(row => row.folderId === item.folderId).map(row => row.deckId));
        await study.commitBatchGroup(
          { folderId: item.folderId, ...prior.candidate },
          schedule.changes.filter(row => decks.has(row.deckId)),
          () => checkDay(plan.day),
          checkpoint,
        );
        return { ...view(study, job, draft), saved: item.folderId ? 'deckConfigSave' : 'configSave' };
      }
      db.transaction(() => {
        checkDay(plan.day);
        checkpoint();
      });
      return view(study, job, draft);
    }
    if (input.action !== 'resume' && !(input.action === 'discard' && plan.phase === 'preview')) throw expired();
    // 旧计划失效后保留已提交参数。未完成组只能在重新展示计划后继续。
    for (const item of job.items.slice(0, plan.completed)) {
      if (item.prior?.result.status === 'applied') item.prior.candidate = undefined;
    }
    job.plan = undefined;
  }
  if (input.action === 'confirm' || input.action === 'preview') throw expired();
  // 只信任本服务刚提交的连续步骤。重启、其他写入或跨窗口操作后重新核对已完成范围。
  const last = lastStep.get(study);
  if (input.action === 'step' && (last?.token !== job.token || last.stamp !== stamp)) {
    checkScope();
  }
  if (input.action !== 'step') {
    if (input.action === 'discard') {
      job.items = [];
      job.cursor = 0;
    } else {
      if (
        input.action === 'resume'
          ? !plan && state.phase !== 'running' && state.phase !== 'ready'
          : state.phase !== 'idle' && state.phase !== 'done'
      )
        throw stale();
      rebuild(study, job, input.action === 'resume', draft);
    }
    job.done = undefined;
    db.transaction(() => {
      verify();
      if (plan) db.setSetting(planKey, null);
      persist();
    });
    return view(study, job, draft);
  }
  if (state.phase !== 'running') throw stale();
  const item = job.items[job.cursor];
  const { folderId, title } = item;
  const options = baseline(study, job, job.cursor, draft);
  const fingerprint = optimizationFingerprint(db, options);
  let status: Result['status'] = 'skipped';
  let reason = '';
  let candidate: Candidate | undefined;
  let weights: number[] | undefined;
  if (item.prior && item.prior.fingerprint === fingerprint && item.prior.result.status !== 'failed') {
    candidate = item.prior.candidate;
    ({ status, reason } = item.prior.result);
  } else if (item.count < MIN_OPTIMIZATION_REVIEWS) {
    reason = t('可用复习记录太少（至少 {0} 条），暂不优化。', MIN_OPTIMIZATION_REVIEWS);
  } else {
    try {
      const trained = await optimizeParameters(
        db,
        options,
        options.modelVersion === 'FSRS-6' ? control?.id : undefined,
      );
      reason = reasonFor(trained);
      if (trained.assessment?.eligibility === 'adoptable') {
        if (draft) candidate = { fsrsWeights: trained.weights, fsrsVersion: options.modelVersion };
        else weights = trained.weights;
        status = draft ? 'staged' : 'applied';
      }
    } catch (error) {
      status = 'failed';
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  // 未提交的组保留原游标，续训时重新计算。已提交组绝不因迟到的停止请求回滚。
  if (control && Atomics.compareExchange(control.flag, 0, 0, 2) === 1) return state;
  const checkpoint = (effective?: ReviewSettings) => {
    item.prior = {
      fingerprint: effective ? optimizationFingerprint(db, inputFor(study, folderId, effective)) : fingerprint,
      result: { folderId, title, status, reason },
      candidate,
    };
    job.cursor++;
    persist();
  };
  if (weights) {
    await study.saveOptimization(folderId, weights, verify, checkpoint);
    return { ...view(study, job, draft), saved: folderId ? 'deckConfigSave' : 'configSave' };
  }
  db.transaction(() => {
    verify();
    checkpoint();
  });
  return view(study, job, draft);
}
