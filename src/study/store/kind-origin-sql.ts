/** 转型撤销仅在本库本次打开期间有效。调用方只持有令牌，不允许从界面回写任意旧设置。 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Repository } from '../../core/model';
import { t } from '../../core/i18n';
import { removeTodoSetting } from '../../sync/store';

const fields = ['todoOrigin', 'todoAdjustment', 'readingPendingGrade'] as const;

function prepare(repository: Repository) {
  repository
    .query(`CREATE TEMP TABLE IF NOT EXISTS kind_todo_undo(
    token TEXT PRIMARY KEY, node_id TEXT NOT NULL, previous TEXT NOT NULL, expected TEXT NOT NULL
  ) WITHOUT ROWID`)
    .run();
  repository.query('CREATE INDEX IF NOT EXISTS temp.kind_todo_by_card ON kind_todo_undo(node_id)').run();
}

export function rememberKindTodo(repository: Repository, id: string, before: unknown[], after: unknown[]) {
  prepare(repository);
  const token = randomUUID();
  repository
    .query('INSERT INTO temp.kind_todo_undo VALUES(?,?,?,?)')
    .run(token, id, JSON.stringify(before), JSON.stringify(after));
  return token;
}

export function restoreKindTodo(repository: Repository, id: string, token: string, current: unknown[]) {
  prepare(repository);
  const row = repository
    .query('SELECT previous,expected FROM temp.kind_todo_undo WHERE token=? AND node_id=?')
    .get(token, id);
  if (!row || !isDeepStrictEqual(JSON.parse(String(row.expected)), current))
    throw Error(t('卡片已变化，无法撤销这次转换。'));
  const previous: unknown[] = JSON.parse(String(row.previous));
  fields.forEach((field, i) => {
    if (previous[i] == null) removeTodoSetting(repository, id, field);
    else repository.setSetting(field + ':' + id, previous[i]);
  });
  repository.query('DELETE FROM temp.kind_todo_undo WHERE token=?').run(token);
}
