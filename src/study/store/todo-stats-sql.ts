/** 待办卡片分布统计 SQL：按互斥类别聚合作用域内全部非复习中卡片（含未入复习与待办暂停检测卡）。 */
import type { Repository, TodoCountSet, TodoCountsData } from '../../core/model';

type TodoCountsReader = {
  readonly query: (sql: `SELECT ${string}`) => Pick<ReturnType<Repository['query']>, 'get'>;
};

type RawTodoCountsRow = {
  total: number | null;
  inc_fresh: number | null;
  inc_regular: number | null;
  inc_paused_cloze: number | null;
  inc_completed: number | null;
  exc_fresh: number | null;
  exc_regular: number | null;
  exc_paused_cloze: number | null;
  exc_completed: number | null;
  exc_hold: number | null;
  exc_buried: number | null;
};

function toSet(
  fresh: number,
  regular: number,
  pausedCloze: number,
  completed: number,
  hold: number,
  buried: number,
  total: number,
): TodoCountSet {
  return { fresh, regular, pausedCloze, completed, hold, buried, total };
}

export function queryTodoCountsData(
  repository: TodoCountsReader,
  input: { scope: string; args: unknown[]; now: number },
): TodoCountsData {
  const { scope, args, now } = input;
  const typedArgs = args as Array<string | number | null>;
  const row = repository
    .query(
      `SELECT COUNT(*) AS total,
        SUM(CASE WHEN bucket='fresh' THEN 1 ELSE 0 END) AS inc_fresh,
        SUM(CASE WHEN bucket='regular' THEN 1 ELSE 0 END) AS inc_regular,
        SUM(CASE WHEN bucket='pausedCloze' THEN 1 ELSE 0 END) AS inc_paused_cloze,
        SUM(CASE WHEN bucket='completed' THEN 1 ELSE 0 END) AS inc_completed,
        SUM(CASE WHEN is_hold=0 AND eff_buried=0 AND bucket='fresh' THEN 1 ELSE 0 END) AS exc_fresh,
        SUM(CASE WHEN is_hold=0 AND eff_buried=0 AND bucket='regular' THEN 1 ELSE 0 END) AS exc_regular,
        SUM(CASE WHEN is_hold=0 AND eff_buried=0 AND bucket='pausedCloze' THEN 1 ELSE 0 END) AS exc_paused_cloze,
        SUM(CASE WHEN is_hold=0 AND eff_buried=0 AND bucket='completed' THEN 1 ELSE 0 END) AS exc_completed,
        SUM(CASE WHEN is_hold=1 THEN 1 ELSE 0 END) AS exc_hold,
        SUM(CASE WHEN eff_buried=1 THEN 1 ELSE 0 END) AS exc_buried
      FROM (
        SELECT
          is_hold,
          CASE WHEN is_hold=0 AND is_buried=1 THEN 1 ELSE 0 END AS eff_buried,
          CASE
            WHEN is_dismissed=1 OR (is_hold=0 AND read_enabled=0) THEN 'completed'
            WHEN is_paused_cloze=1 THEN 'pausedCloze'
            WHEN reps>0 THEN 'regular'
            ELSE 'fresh'
          END AS bucket
        FROM (
          SELECT
            n.kind,
            EXISTS (SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='hold') AS is_hold,
            CASE WHEN (CASE WHEN n.kind='cloze' THEN COALESCE(s.enabled,0) ELSE COALESCE(s.enabled,1) END)=1
              AND COALESCE(s.buried_until,0)>? THEN 1 ELSE 0 END AS is_buried,
            CASE WHEN n.kind='cloze' THEN COALESCE(s.enabled,0) ELSE COALESCE(s.enabled,1) END AS read_enabled,
            COALESCE(s.reps,0) AS reps,
            CASE WHEN n.kind='cloze' AND (COALESCE(r.stage,0)>0 OR COALESCE(json_extract(o.value,'$.paused'),0)=1)
              THEN 1 ELSE 0 END AS is_paused_cloze,
            CASE WHEN COALESCE(s.enabled,0)=0 AND (
              SELECT l.action FROM reading_log l
              WHERE l.node_id=n.id AND l.undone_at IS NULL
              ORDER BY l.reviewed_at DESC,l.event_id DESC LIMIT 1
            )='dismiss' THEN 1 ELSE 0 END AS is_dismissed
          FROM nodes n
          LEFT JOIN reading_state s ON s.node_id=n.id
          LEFT JOIN review_cards r ON r.node_id=n.id
          LEFT JOIN settings o ON o.key='todoOrigin:'||n.id
          WHERE ${scope} AND NOT (n.kind='cloze' AND COALESCE(r.enabled,0)=1)
        ) base
        WHERE kind!='cloze' OR read_enabled=1 OR is_hold=1 OR is_dismissed=1
      ) classified`,
    )
    .get(now, ...typedArgs) as RawTodoCountsRow | undefined;

  const total = Number(row?.total || 0);
  return {
    includingInactive: toSet(
      Number(row?.inc_fresh || 0),
      Number(row?.inc_regular || 0),
      Number(row?.inc_paused_cloze || 0),
      Number(row?.inc_completed || 0),
      0,
      0,
      total,
    ),
    excludingInactive: toSet(
      Number(row?.exc_fresh || 0),
      Number(row?.exc_regular || 0),
      Number(row?.exc_paused_cloze || 0),
      Number(row?.exc_completed || 0),
      Number(row?.exc_hold || 0),
      Number(row?.exc_buried || 0),
      total,
    ),
  };
}
