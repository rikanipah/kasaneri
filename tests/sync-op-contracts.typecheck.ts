// 同步事件流请求的编译期边界，涵盖握手、分页、游标和显式返回类型绕过。
import type { DatabaseClient } from '../src/app/database-client';
import type { BridgeRequest, SyncOpRequest } from '../src/core/action-contracts';
import type { SyncOp } from '../src/sync/op-reducers';

export async function checkSyncOps(request: SyncOpRequest) {
  const indexId: string = await request('syncOpIndex');
  const existing: string | null = await request('syncOpIndex', { readOnly: true });
  // @ts-expect-error 握手只读时尚未初始化索引。
  const required: string = await request('syncOpIndex', { readOnly: true });
  const cursor = { deviceId: 'peer', indexId };
  const sinceSeq: number = await request('syncOpCursor', cursor);
  const page = await request('syncOpsStream', { sinceSeq, limit: 10, studyChanges: 1 });
  const ops: SyncOp[] = page.ops;
  if (page.reset) {
    const next: 0 = page.nextSeq;
    const more: false = page.more;
    return { next, more };
  }
  await request('syncOpCursor', { ...cursor, seq: page.nextSeq });
  return { existing, required, ops };
}

export function checkFallback(bridge: BridgeRequest, db: DatabaseClient) {
  checkSyncOps(bridge);
  checkSyncOps(db.request);
  // @ts-expect-error 最大序号查询不接受参数。
  bridge('syncOpsStreamMax', {});
  // @ts-expect-error 数据库客户端也必须拒绝额外参数。
  db.request('syncOpsStreamMax', 1);
  // @ts-expect-error 只读标志必须是布尔值。
  bridge('syncOpIndex', { readOnly: 1 });
  // @ts-expect-error 分页必须提供上限。
  bridge('syncOpsStream', { sinceSeq: 0 });
  // @ts-expect-error 游标必须指明对端索引。
  bridge('syncOpCursor', { deviceId: 'peer' });
  // @ts-expect-error 不允许显式指定返回值来绕过游标契约。
  bridge<number>('syncOpCursor', {});
  // @ts-expect-error 只读不能传入字符串。
  db.request('syncOpIndex', { readOnly: 'true' });
  // @ts-expect-error 同步兼容标记只能传 1 或省略。
  db.request('syncOpsStream', { sinceSeq: 0, limit: 5, studyChanges: true });
  // @ts-expect-error 游标序号不能是字符串。
  db.request('syncOpCursor', { deviceId: 'peer', indexId: 'stream', seq: '1' });
  // @ts-expect-error 不允许显式指定返回类型跳过分页参数。
  db.request<string>('syncOpsStream', {});
}
