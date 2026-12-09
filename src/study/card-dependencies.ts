/** 计算手动先修依赖及被锁定的卡片集合。 */
import { t } from '../core/i18n';
import type { Repository } from '../data/database';
import type { DependencyOverride } from '../core/model';
import { recordMemoryEvent, recordPrerequisiteRelation } from '../sync/memory-ops';
import { scheduledIntervalDays } from './quota';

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
}

function isMasteredRow(
  row: MasteryRow | undefined,
  limits: { reviewDays: number; readingDays: number; dayStartHour: number },
): boolean {
  if (!row || row.kind !== 'cloze') return false;
  if (Number(row.reviewEnabled) !== 1 || Number(row.hasState) !== 1) return false;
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
  ) => { reviewDays: number; readingDays: number; dayStartHour: number };
  constructor(
    private readonly repository: Repository,
    thresholds?: (
      id: string,
      location?: { folderId: string | null; reviewDeckId: string | null },
    ) => { reviewDays: number; readingDays: number; dayStartHour: number },
  ) {
    this.thresholds =
      thresholds ??
      (() => {
        const settings = repository.getSetting('studySettings') as any;
        return {
          reviewDays: settings?.prerequisiteReviewDays ?? 4,
          readingDays: settings?.prerequisiteReadingDays ?? 4,
          dayStartHour: settings?.dayStartHour ?? 4,
        };
      });
  }

  prerequisites(id: string): string[] {
    return this.repository
      .query(`
      SELECT o.prerequisite_id AS prerequisiteId
      FROM card_dependency_overrides o
      WHERE o.mode='require' AND o.dependent_id=? AND ${liveClozeCard('p')} AND ${liveClozeCard('d')}
    `)
      .all(id)
      .map(row => String(row.prerequisiteId));
  }

  list(id: string) {
    const rows = this.repository
      .query(`
      SELECT o.prerequisite_id AS prerequisiteId,o.dependent_id AS dependentId,o.mode,prerequisite.title
      FROM card_dependency_overrides o
      JOIN nodes prerequisite ON prerequisite.id=o.prerequisite_id
      WHERE o.mode='require' AND o.dependent_id=? AND ${liveClozeCard('p')} AND ${liveClozeCard('d')}
      ORDER BY prerequisite.title COLLATE NOCASE,o.prerequisite_id
    `)
      .all(id) as unknown as Array<Rule & { title: string }>;
    if (!rows.length) return [];
    const ids = rows.map(row => row.prerequisiteId);
    const mastery = this.masteryRows(ids);
    const ratings = this.effectiveRatings(ids, mastery);
    return rows.map(({ prerequisiteId, title, mode }) => {
      const row = mastery.get(prerequisiteId);
      return {
        id: prerequisiteId,
        title,
        mode,
        mastered: isMasteredRow(row, this.thresholds(prerequisiteId, row)),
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
      const endpoints = this.repository
        .query(`SELECT count(*) AS n FROM nodes WHERE id IN (?,?) AND ${kindFilter} AND deleted_at IS NULL`)
        .get(dependentId, prerequisiteId);
      if (endpoints?.n !== 2) throw Error(mode === 'require' ? t('请选择另一张检测卡片。') : t('卡片不存在。'));
      if (expected !== undefined) {
        const rule = this.repository
          .query('SELECT mode FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?')
          .get(prerequisiteId, dependentId);
        if ((rule?.mode ?? null) !== expected) throw Error(t('先修设置已变化，请重新打开卡片信息。'));
      }
      if (mode === null) {
        const changes = Number(
          this.repository
            .query('DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?')
            .run(prerequisiteId, dependentId).changes,
        );
        if (changes)
          recordMemoryEvent(this.repository, {
            scope: 'prerequisite',
            a: dependentId,
            b: prerequisiteId,
            state: 'off',
            payload: {},
          });
      } else {
        this.repository
          .query(`
          INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,?,'manual')
          ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode=excluded.mode,origin='manual'
        `)
          .run(prerequisiteId, dependentId, mode);

        recordPrerequisiteRelation(this.repository, dependentId, prerequisiteId);
      }
      if (mode !== 'ignore' && this.formsCycle(prerequisiteId, dependentId)) throw Error(t('这条先修关系会形成循环。'));
    });
  }

  private formsCycle(prerequisiteId: string, dependentId: string): boolean {
    return !!this.repository
      .query(`
      WITH RECURSIVE edges(prerequisiteId,dependentId) AS (
        SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'
      ), descendants(id) AS (
        SELECT dependentId FROM edges WHERE prerequisiteId=? AND dependentId=?
        UNION
        SELECT e.dependentId FROM edges e JOIN descendants d ON d.id=e.prerequisiteId
      )
      SELECT 1 FROM descendants WHERE id=? LIMIT 1
    `)
      .get(prerequisiteId, dependentId, prerequisiteId);
  }

  blocked(): Set<string> {
    const edges = this.repository
      .query(`
      SELECT o.prerequisite_id AS prerequisiteId,o.dependent_id AS dependentId
      FROM card_dependency_overrides o
      WHERE o.mode='require' AND ${liveClozeCard('p')} AND ${liveClozeCard('d')}
    `)
      .all() as unknown as Array<Pick<Rule, 'prerequisiteId' | 'dependentId'>>;
    const downstream = new Map<string, string[]>();
    for (const edge of edges) {
      const children = downstream.get(edge.prerequisiteId) ?? [];
      children.push(edge.dependentId);
      downstream.set(edge.prerequisiteId, children);
    }

    const parents = this.masteryRows([...downstream.keys()]);
    const blocked = new Set<string>();
    for (const [id, children] of downstream) {
      const row = parents.get(id);
      if (!isMasteredRow(row, this.thresholds(id, row))) for (const child of children) blocked.add(child);
    }

    for (const id of blocked) for (const child of downstream.get(id) ?? []) blocked.add(child);
    return blocked;
  }

  private masteryRows(ids: readonly string[]): Map<string, MasteryRow> {
    const rows = new Map<string, MasteryRow>();
    const unique = [...new Set(ids)];
    if (!unique.length) return rows;
    const found = this.repository
      .query(`
      SELECT n.id AS id,n.kind AS kind,n.folder_id AS folderId,rc.review_deck_id AS reviewDeckId,
        rs.enabled AS readingEnabled,rs.interval_ms AS readingInterval,rs.reps AS readingReps,
        rc.enabled AS reviewEnabled,rc.state IS NOT NULL AS hasState,
        json_extract(rc.state,'$.finalIntervalDays') AS finalIntervalDays,
        json_extract(rc.state,'$.dueAt') AS stateDueAt,
        rc.scheduled_days AS scheduledDays,
        rc.last_review_at AS lastReviewAt,rc.due_at AS dueAt,rc.stage AS stage
      FROM nodes n
      LEFT JOIN reading_state rs ON rs.node_id=n.id
      LEFT JOIN review_cards rc ON rc.node_id=n.id
      WHERE n.deleted_at IS NULL AND n.id IN(SELECT value FROM json_each(?))
    `)
      .all(JSON.stringify(unique)) as unknown as Array<MasteryRow & { id: string }>;
    for (const row of found) rows.set(String(row.id), row);
    return rows;
  }

  private effectiveRatings(ids: readonly string[], mastery: Map<string, MasteryRow>): Map<string, number> {
    const result = new Map<string, number>();
    const activeIds = [...new Set(ids)].filter(id => Number(mastery.get(id)?.hasState) === 1);
    if (!activeIds.length) return result;
    const rows = this.repository
      .query(`
      WITH ranked AS (
        SELECT rl.node_id AS id,rl.rating,
          ROW_NUMBER() OVER (
            PARTITION BY rl.node_id
            ORDER BY CASE WHEN rl.after_state=rc.state THEN 0 ELSE 1 END,rl.reviewed_at DESC,rl.event_id DESC
          ) AS rn
        FROM review_log rl
        JOIN review_cards rc ON rc.node_id=rl.node_id
        WHERE rl.node_id IN(SELECT value FROM json_each(?))
          AND rl.undone_at IS NULL
          AND (
            rl.after_state=rc.state
            OR (
              rl.algorithm_version='anki:historical'
              AND rc.last_review_at IS NOT NULL
              AND rl.reviewed_at>=(rc.last_review_at/1000)*1000
              AND rl.reviewed_at<(rc.last_review_at/1000)*1000+1000
              AND json_extract(rl.details,'$.anki.type') IS NOT 4
            )
          )
      )
      SELECT id,rating FROM ranked WHERE rn=1
    `)
      .all(JSON.stringify(activeIds)) as Array<{ id: string; rating: number }>;
    for (const row of rows) result.set(String(row.id), Number(row.rating));
    return result;
  }
}
