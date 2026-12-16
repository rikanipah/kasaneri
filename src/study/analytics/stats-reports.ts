/** 复习、待办统计报表与工作负载模拟计算。 */
import { t } from '../../core/i18n';
import { isReviewDeckId, isSystemFolderId } from '../../core/model';
import { dayStartMs, offsetStudyDayStart } from '../../core/study-day';
import {
  inDeck,
  inReviewDeck,
  queryReadingStatisticsData,
  queryStatisticsSummaryAndForecast,
  readingDue,
  readingEligible,
  readingReleaseAt,
} from '../store';
import { computeAnkiStats, studyDayDateKey, type StatsFilter } from './stats-graphs';
import type { StatsContext } from './stats';

export interface StatisticsInput {
  folderId?: string;
  days?: number;
  span?: 'year' | 'all';
  query?: string;
  filter?: StatsFilter;
}

export function statistics(context: StatsContext, input: StatisticsInput = {}) {
  const repository = context.store.repository;
  if (input.query && input.query.trim()) repository.flushFtsDirty();
  const now = context.now(),
    days = Math.max(7, Math.min(366, Math.floor(Number(input.days) || 30))),
    from = offsetStudyDayStart(now, context.pool.getSettings().dayStartHour, 1 - days),
    args: Array<string | number | null> = [],
    where = ['n.deleted_at IS NULL', "n.kind!='folder'"];
  const isGlobal = !input.folderId && !input.filter?.where;
  if (input.folderId) {
    if (isReviewDeckId(input.folderId)) where.push("n.kind='cloze'", inReviewDeck);
    else where.push(inDeck);
    args.push(input.folderId);
  }
  if (input.filter?.where) {
    where.push(`(${input.filter.where})`);
    args.push(...input.filter.args);
  }
  const scope = where.join(' AND ');
  const { summary, forecast, addedRows } = queryStatisticsSummaryAndForecast(
    repository,
    scope,
    args,
    now,
    from,
    context.pool.getSettings().dayStartHour,
  );
  const { extra, ...anki } = computeAnkiStats(context, scope, args, input.span === 'all' ? 'all' : 'year', {
    fromMs: from,
    isGlobal,
  });
  return {
    title: input.folderId ? context.pool.getProfiles().configuration(input.folderId).path : t('全部牌组'),
    folderId: input.folderId ?? null,
    query: input.query ?? '',
    days,
    summary,
    daily: extra.daily,
    ratings: extra.ratings,
    forecast,
    today: extra.today,
    intervalBuckets: extra.intervalBuckets,
    stabilityBuckets: extra.stabilityBuckets,
    difficultyBuckets: extra.difficultyBuckets,
    buttons: extra.buttons,
    hourly: extra.hourly,
    added: addedRows,
    studiedDays: extra.studiedDays,
    ...anki,
  };
}

export function readingStatistics(context: StatsContext, input: StatisticsInput = {}) {
  const repository = context.store.repository;
  const profiles = context.pool.getProfiles();
  if (input.query && input.query.trim()) repository.flushFtsDirty();
  const now = context.now(),
    hour = context.pool.getSettings().dayStartHour;
  const span = input.span === 'all' ? 'all' : 'year';
  const days = Math.max(7, Math.min(366, Math.floor(Number(input.days) || 30)));
  const from = span === 'all' ? 0 : offsetStudyDayStart(now, hour, 1 - days),
    args: Array<string | number | null> = [],
    where = ['n.deleted_at IS NULL', "n.kind!='folder'"];
  if (input.folderId) {
    if (isReviewDeckId(input.folderId)) where.push("n.kind='cloze'", inReviewDeck);
    else where.push(inDeck);
    args.push(input.folderId);
  }
  if (input.filter?.where) {
    where.push(`(${input.filter.where})`);
    args.push(...input.filter.args);
  }
  const scope = where.join(' AND ');
  const { summary, actions, daily, forecast, allReadBuckets } = queryReadingStatisticsData(repository, {
    scope,
    args,
    now,
    from,
    shift: '-' + hour + ' hours',
    readingEligible,
    readingDue,
    readingReleaseAt,
  });
  const calendar: Record<string, number> = {};
  const todayStart = dayStartMs(now, hour);
  const todayDetail = { actionCount: 0, readCount: 0, laterCount: 0, soonCount: 0, doneCount: 0 };
  for (const row of allReadBuckets) {
    const at = Number(row.bucket) * 900000;
    const cnt = Number(row.cnt);
    const key = studyDayDateKey(at, hour);
    calendar[key] = (calendar[key] || 0) + cnt;
    if (at >= todayStart) {
      todayDetail.actionCount += cnt;
      if (row.action === 'read') todayDetail.readCount += cnt;
      else if (row.action === 'later') todayDetail.laterCount += cnt;
      else if (row.action === 'soon') todayDetail.soonCount += cnt;
      else if (row.action === 'dismiss') todayDetail.doneCount += cnt;
    }
  }
  const folders = [...profiles.folders.keys()]
    .filter(id => !isReviewDeckId(id) && !isSystemFolderId(id))
    .map(id => ({ id, path: profiles.path(id) }))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));
  const studiedDays = new Set(daily.map(row => String(row.day))).size;
  const countOf = (action: string) => Number(actions.find(row => row.action === action)?.count || 0);
  return {
    title: input.folderId ? profiles.path(input.folderId) : t('全部目录'),
    folderId: input.folderId ?? null,
    query: input.query ?? '',
    span,
    days,
    summary,
    actions,
    daily,
    forecast,
    studiedDays,
    read: countOf('read'),
    later: countOf('later'),
    soon: countOf('soon'),
    done: countOf('dismiss'),
    studyToday: studyDayDateKey(now, hour),
    calendar,
    todayDetail,
    folders,
  };
}

export { simulateWorkload } from './workload';
