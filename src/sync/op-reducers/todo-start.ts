/** 首次登记时保留不可变的原始等待参数和到期时刻。旧端没有凭据时不声称知道其设置。 */
import { createHash } from 'node:crypto';
import type { CardContent, Repository } from '../../core/model';
import type { TodoOrigin } from '../../core/todo-cycle';
import { insertTodoStart, localClearId } from '../store';

type Seed = NonNullable<CardContent['todoStart']>;
type Initial = Omit<Seed, 'checksum'>;

export function validOrigin(o: TodoOrigin | undefined): o is TodoOrigin {
  return (
    !!o &&
    typeof o === 'object' &&
    typeof o.paused === 'boolean' &&
    Object.keys(o).every(key => ['read', 'later', 'sort', 'paused', 'pending'].includes(key)) &&
    Number.isFinite(o.read) &&
    o.read >= 1 &&
    o.read <= 3650 &&
    [o.later, o.sort].every(n => Number.isInteger(n) && n >= 1 && n <= 36500) &&
    (o.pending === undefined || (Number.isSafeInteger(o.pending) && o.pending >= 1 && o.pending <= 3650))
  );
}

export function rememberTodoStart(db: Repository, id: string, due: number, origin: TodoOrigin) {
  if (!db.ascendingTodoPriority || db.getSetting('todoStartUnavailable:' + id)) return;
  db.setSetting('todoOrigin:' + id, origin);
  if (!db.getSetting(`todoStart:${id}`) && !localClearId(db, id)) db.setSetting('todoStart:' + id, { due, origin });
}

export function bindTodoStart(versionId: string, data: Initial): Seed {
  const { due, origin } = data;
  const checksum = createHash('sha256')
    .update(JSON.stringify(['todo-start-v1', versionId, due, origin]))
    .digest('hex');
  return { due, origin, checksum };
}

export function validTodoStart(versionId: string, value: CardContent) {
  const data = value.todoStart;
  if (data === undefined) return true;
  return (
    !!data &&
    value.kind !== 'folder' &&
    value.priorityScale === 'ascending-v1' &&
    validOrigin(data.origin) &&
    !data.origin.paused &&
    Number.isSafeInteger(data.due) &&
    Math.abs(data.due) <= 8640000000000000 &&
    bindTodoStart(versionId, data).checksum === data.checksum
  );
}

type TodoStartReader = Parameters<typeof localClearId>[0] & {
  readonly ascendingTodoPriority: boolean;
  getSetting(key: `todoStart:${string}`): unknown;
};
export function captureTodoStart(db: TodoStartReader, id: string) {
  if (!db.ascendingTodoPriority) return;
  const seed = db.getSetting(`todoStart:${id}`) as Initial | null;
  if (seed && !localClearId(db, id)) return { todoStart: { ...seed, checksum: '' } };
}

export function receiveTodoStart(db: Repository, id: string, versionId: string, value: CardContent) {
  if (!db.ascendingTodoPriority || value.kind === 'folder' || localClearId(db, id)) return;
  const seed = value.todoStart;
  if (!seed || !validTodoStart(versionId, value)) {
    db.setSetting('todoStartUnavailable:' + id, true);
    return;
  }
  if (!insertTodoStart(db, id, seed.due)) return;
  rememberTodoStart(db, id, seed.due, seed.origin);
}
