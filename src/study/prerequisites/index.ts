/** 计算手动先修依赖及被锁定的卡片集合（达标判定与传递回锁由共享 Rust 核心 kn-domain 统一实现）。 */
import { t } from '../../core/i18n';
import type { DependencyOverride, Repository } from '../../core/model';
import { callRustDomain } from '../../core/rust-core';
import { hostTimeZone } from '../../core/study-day';
import { recordMemoryEvent, recordPrerequisiteRelation } from '../../sync/op-reducers';
import {
  type DependencyMasteryRow as MasteryRow,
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

function toMasteryInput(row: MasteryRow, reviewDaysThreshold: number) {
  return {
    id: String(row.id),
    kind: String(row.kind),
    reviewEnabled: Number(row.reviewEnabled) === 1,
    hasState: Number(row.hasState) === 1,
    hold: Number(row.holdTag || 0) === 1,
    buriedUntil: Math.trunc(Number(row.buriedUntil || 0)),
    stage: Math.trunc(Number(row.stage || 0)),
    dueAt: Math.trunc(Number(row.dueAt || 0)),
    lastReviewAt:
      row.lastReviewAt !== null && Number.isFinite(Number(row.lastReviewAt))
        ? Math.trunc(Number(row.lastReviewAt))
        : null,
    finalIntervalDays:
      row.finalIntervalDays === null || row.finalIntervalDays === undefined ? null : Number(row.finalIntervalDays),
    scheduledDays: Number(row.scheduledDays || 0),
    stateDueAt: row.stateDueAt ?? null,
    reviewDaysThreshold,
  };
}

function isMasteredRow(
  row: MasteryRow | undefined,
  limits: { reviewDays: number; dayStartHour: number },
  now: number,
): boolean {
  if (!row) return false;
  return callRustDomain<boolean>('isMasteredCard', {
    card: toMasteryInput(row, limits.reviewDays),
    nowMs: Math.trunc(now),
    dayStartHour: Math.max(0, Math.min(23, Math.trunc(limits.dayStartHour))),
    tz: hostTimeZone(),
  });
}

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
        const settings = repository.getSetting('studySettings') as {
          prerequisiteReviewDays?: number;
          dayStartHour?: number;
        } | null;
        return {
          reviewDays: settings?.prerequisiteReviewDays ?? 4,
          dayStartHour: settings?.dayStartHour ?? 4,
        };
      });
  }

  prerequisites(id: string): string[] {
    return queryRequiredPrerequisites(this.repository, id);
  }

  list(id: string) {
    const rows = queryPrerequisiteRows(this.repository, id);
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
        mode: mode as 'require',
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
    const edges = queryAllRequiredDependencyEdges(this.repository);
    if (!edges.length) return new Set<string>();
    const prereqIds = [...new Set(edges.map(e => e.prerequisiteId))];
    const parents = this.masteryRows(prereqIds);
    const now = this.now();
    let dayStartHour = 4;
    const cards = [...parents.values()].map(row => {
      const limits = this.thresholds(String(row.id), row);
      dayStartHour = limits.dayStartHour;
      return toMasteryInput(row, limits.reviewDays);
    });
    const out = callRustDomain<{ blockedIds: string[] }>('computePrereqGraph', {
      nowMs: Math.trunc(now),
      dayStartHour: Math.max(0, Math.min(23, Math.trunc(dayStartHour))),
      tz: hostTimeZone(),
      edges: edges.map(e => ({ prerequisiteId: e.prerequisiteId, dependentId: e.dependentId })),
      cards,
      presentIds: [],
    });
    return new Set(out.blockedIds);
  }

  mastered(id: string): boolean {
    const row = this.masteryRows([id]).get(id);
    return isMasteredRow(row, this.thresholds(id, row), this.now());
  }

  private masteryRows(ids: readonly string[]): Map<string, MasteryRow> {
    const rows = new Map<string, MasteryRow>();
    const unique = [...new Set(ids)];
    if (!unique.length) return rows;
    const found = queryDependencyMasteryRows(this.repository, unique);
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
