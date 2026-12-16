/** Worker 运行时上下文与动作处理器类型定义。 */
import type { CardCatalog } from '../catalog';
import type { WorkerReplyMessage } from '../core/action-contracts';
import type { Anchor, Material } from '../core/model';
import type { UnknownObject } from '../data/contracts';
import type { Repository } from '../data/database';
import type { CardRelations } from '../data/relations';
import type { DirectoryProjection } from '../folders/directory';
import type { StudyService } from '../study/study';
import type { ContentAssets, ContentJournal } from '../sync/content-sync';
import type { createEventIndexReader } from '../sync/op-reducers';

export interface WorkerRuntimeOps {
  readonly contentJournal: () => ContentJournal;
  readonly contentAssets: () => ContentAssets;
  readonly getEventIndex: () => ReturnType<typeof createEventIndexReader>;
  readonly scheduleFtsFlush: (delayMs?: number) => void;
  readonly notify: (reply: WorkerReplyMessage) => void;
  readonly close: () => void;
}

export interface WorkerRuntimeContext {
  readonly repository: Repository;
  readonly study: StudyService;
  readonly catalog: CardCatalog;
  readonly directory: DirectoryProjection;
  readonly relations: CardRelations;
  readonly ops: WorkerRuntimeOps;
}

export type WorkerActionHandler = (
  ctx: WorkerRuntimeContext,
  payload: unknown,
  body: UnknownObject,
) => unknown | Promise<unknown>;

export function asStr(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export type { Anchor, Material };
