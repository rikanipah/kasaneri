/** 计算手动先修依赖及被锁定的卡片集合。 */
import { t } from '../../core/i18n';
import type { Repository } from '../../core/model';
import type { DependencyOverride } from '../../core/model';
import { recordMemoryEvent, recordPrerequisiteRelation } from '../../sync/op-reducers';
import { scheduledIntervalDays } from '../../core/study-day';
import {
  countActiveEndpoints,
  deleteDependencyOverride,
  getDependencyOverrideMode,
  hasDependencyCycle,
  queryAllRequiredDependencyEdges,
  queryDependencyMasteryRows,
  queryEffectiveRatingsBatch,
  queryPrerequisiteRows,
  queryRequiredPrerequisites,
  upsertDependencyOverride,
} from '../store';

interface Rule {
  prerequisiteId: string;
  dependentId: string;
  mode: DependencyOverride;
}

interface MasteryRow {
  kind: string;
  folderId: string | null;
  reviewDeckId: string | null;
  readingEnabled: number | null;
  readingInterval: number | null;
  readingReps: number | null;
  reviewEnabled: number | null;
  hasState: number | null;
  finalIntervalDays: number | null;
  stateDueAt: string | null;
  scheduledDays: number | null;
  lastReviewAt: number | null;
  dueAt: number | null;
  stage: number | null;
  buriedUntil: number | null;
  holdTag: number | null;
}

function isMasteredRow(
  row: MasteryRow | undefined,
  limits: { reviewDays: number; dayStartHour: number },
  now: number,
): boolean {
  if (!row || row.kind !== 'cloze') return false;
  if (Number(row.reviewEnabled) !== 1 || Number(row.hasState) !== 1) return false;
  if (Number(row.holdTag || 0) === 1) return false;
  if (Number(row.buriedUntil || 0) > now) return false;
  const last = row.lastReviewAt;
  if (last === null || !Number.isFinite(Number(last)) || Number(row.stage) !== 2) return false;
  const interval = scheduledIntervalDays(
    {
      finalIntervalDays:
        row.finalIntervalDays === null || row.finalIntervalDays === undefined
          ? undefined
          : Number(row.finalIntervalDays),
      dueAt: row.stateDueAt ?? undefined,
      scheduledDays: Number(row.scheduledDays || 0),
      state: Number(row.stage),
      lastReviewAt: new Date(Number(last)).toISOString(),
    },
    Number(row.dueAt),
    limits.dayStartHour,
  );
  return Number.isFinite(interval) && interval >= limits.reviewDays;
}

const liveClozeCard = (
  alias: string,
) => `EXISTS(SELECT 1 FROM nodes ${alias} WHERE ${alias}.id=o.${alias === 'p' ? 'prerequisite_id' : 'dependent_id'}
  AND ${alias}.kind='cloze' AND ${alias}.deleted_at IS NULL)`;

export class CardDependencies {
  private readonly thresholds: (
    id: string,
    location?: { folderId: string | null; reviewDeckId: string | null },
  ) => { reviewDays: number; dayStartHour: number };
  constructor(
    private readonly repository: Repository,
    thresholds?: (
      id: string,
      location?: { folderId: string | null; reviewDeckId: string | null },
    ) => { reviewDays: number; dayStartHour: number },
    private readonly now: () => number = () => Date.now(),
  ) {
    this.thresholds =
      thresholds ??
      (() => {
        const settings = repository.getSetting('studySettings') as any;
        return {
          reviewDays: settings?.prerequisiteReviewDays ?? 4,
          dayStartHour: settings?.dayStartHour ?? 4,
        };
      });
  }

  prerequisites(id: string): string[] {
    return queryRequiredPrerequisites(this.repository, id, `${liveClozeCard('p')} AND ${liveClozeCard('d')}`);
  }

  list(id: string) {
    const rows = queryPrerequisiteRows(
      this.repository,
      id,
      `${liveClozeCard('p')} AND ${liveClozeCard('d')}`,
    ) as unknown as Array<Rule & { title: string }>;
    if (!rows.length) return [];
    const ids = rows.map(row => row.prerequisiteId);
    const mastery = this.masteryRows(ids);
    const ratings = this.effectiveRatings(ids, mastery);
    const now = this.now();
    return rows.map(({ prerequisiteId, title, mode }) => {
      const row = mastery.get(prerequisiteId);
      return {
        id: prerequisiteId,
        title,
        mode,
        mastered: isMasteredRow(row, this.thresholds(prerequisiteId, row), now),
        rating: ratings.get(prerequisiteId) ?? null,
      };
    });
  }

  setOverride(
    dependentId: string,
    prerequisiteId: string,
    mode: DependencyOverride,
    expected?: DependencyOverride,
  ): void {
    if (typeof dependentId !== 'string' || typeof prerequisiteId !== 'string' || dependentId === prerequisiteId)
      throw Error(t('请选择另一张检测卡片。'));
    if (mode !== null && mode !== 'require' && mode !== 'ignore') throw Error(t('先修设置无效。'));
    this.repository.transaction(() => {
      const kindFilter = mode === 'require' ? "kind='cloze'" : "kind<>'folder'";
      const endpointsCount = countActiveEndpoints(this.repository, dependentId, prerequisiteId, kindFilter);
      if (endpointsCount !== 2) throw Error(mode === 'require' ? t('请选择另一张检测卡片。') : t('卡片不存在。'));
      if (expected !== undefined) {
        const currentMode = getDependencyOverrideMode(this.repository, prerequisiteId, dependentId);
        if ((currentMode ?? null) !== expected) throw Error(t('先修设置已变化，请重新打开卡片信息。'));
      }
      if (mode === null) {
        const changes = deleteDependencyOverride(this.repository, prerequisiteId, dependentId);
        if (changes)
          recordMemoryEvent(this.repository, {
            scope: 'prerequisite',
            a: dependentId,
            b: prerequisiteId,
            state: 'off',
            payload: {},
          });
      } else {
        upsertDependencyOverride(this.repository, prerequisiteId, dependentId, mode);
        recordPrerequisiteRelation(this.repository, dependentId, prerequisiteId);
      }
      if (mode !== 'ignore' && this.formsCycle(prerequisiteId, dependentId)) throw Error(t('这条先修关系会形成循环。'));
    });
  }

  private formsCycle(prerequisiteId: string, dependentId: string): boolean {
    return hasDependencyCycle(this.repository, prerequisiteId, dependentId);
  }

  blocked(): Set<string> {
    const edges = queryAllRequiredDependencyEdges(
      this.repository,
      `${liveClozeCard('p')} AND ${liveClozeCard('d')}`,
    ) as unknown as Array<Pick<Rule, 'prerequisiteId' | 'dependentId'>>;
    const downstream = new Map<string, string[]>();
    for (const edge of edges) {
      const children = downstream.get(edge.prerequisiteId) ?? [];
      children.push(edge.dependentId);
      downstream.set(edge.prerequisiteId, children);
    }

    const parents = this.masteryRows([...downstream.keys()]);
    const blocked = new Set<string>();
    const now = this.now();
    for (const [id, children] of downstream) {
      const row = parents.get(id);
      if (!isMasteredRow(row, this.thresholds(id, row), now)) for (const child of children) blocked.add(child);
    }

    for (const id of blocked) for (const child of downstream.get(id) ?? []) blocked.add(child);
    return blocked;
  }

  mastered(id: string): boolean {
    const row = this.masteryRows([id]).get(id);
    return isMasteredRow(row, this.thresholds(id, row), this.now());
  }

  private masteryRows(ids: readonly string[]): Map<string, MasteryRow> {
    const rows = new Map<string, MasteryRow>();
    const unique = [...new Set(ids)];
    if (!unique.length) return rows;
    const found = queryDependencyMasteryRows(this.repository, unique) as unknown as Array<MasteryRow & { id: string }>;
    for (const row of found) rows.set(String(row.id), row);
    return rows;
  }

  private effectiveRatings(ids: readonly string[], mastery: Map<string, MasteryRow>): Map<string, number> {
    const result = new Map<string, number>();
    const activeIds = [...new Set(ids)].filter(id => Number(mastery.get(id)?.hasState) === 1);
    if (!activeIds.length) return result;
    const rows = queryEffectiveRatingsBatch(this.repository, activeIds);
    for (const row of rows) result.set(String(row.id), Number(row.rating));
    return result;
  }
}
