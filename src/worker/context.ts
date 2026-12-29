/** Worker 运行时上下文与动作处理器类型定义。 */
import type { CardCatalog } from '../catalog';
import type { writeDirectoryMove } from '../data/directory-moves';
import type { Anchor, Material } from '../core/model';
import type { UnknownObject } from '../data/contracts';
import type { Repository } from '../data/database';
import type { CardRelations } from '../data/relations';
import type { DirectoryProjection } from '../folders/directory';
import type { StudyService } from '../study/study';
import type { ContentAssets, ContentJournal } from '../sync/content-sync';
import type { createEventIndexReader } from '../sync/op-reducers';
import type { bindRepositoryOperations } from './repository-operations';

export interface WorkerRuntimeOps extends ReturnType<typeof bindRepositoryOperations> {
  readonly runOptimizationBatch: (
    input: import('../core/optimization-batch').OptimizationDraftInput,
    draft: boolean,
    control?: import('../core/optimization-batch').TrainingControl,
  ) => ReturnType<typeof import('../study/optimization-batch').runOptimizationBatch>;
  readonly contentJournal: () => ContentJournal;
  readonly contentAssets: () => ContentAssets;
  readonly getEventIndex: () => ReturnType<typeof createEventIndexReader>;
  readonly scheduleFtsFlush: (delayMs?: number) => void;
  readonly writeDirectoryMove: (
    action: Parameters<typeof writeDirectoryMove>[1],
    payload: unknown,
  ) => ReturnType<typeof writeDirectoryMove>;
  readonly close: () => void;
}

// 类型索引只用于按方法选择，不能作为处理器入参。
interface Services {
  readonly repository: Repository;
  readonly study: StudyService;
  readonly catalog: CardCatalog;
  readonly directory: DirectoryProjection;
  readonly relations: CardRelations;
  readonly ops: WorkerRuntimeOps;
}

// 禁止通过单个属性再次取得整个服务或原始 SQL 入口。
type ServiceKeys<K extends keyof Services> =
  | {
      [P in keyof Services[K]]-?: Services[K][P] extends (...args: never[]) => unknown ? P : never;
    }[keyof Services[K]]
  | (K extends 'repository' ? 'dataDir' : never);

type PointStores = {
  save: Parameters<typeof import('../sync/content-sync').withReadingPointSave>[0];
  undo: Parameters<typeof import('../sync/content-sync').withReadingPointUndo>[0];
  issues: Parameters<typeof import('../sync/content-sync').listReadingPointIssues>[0];
  export: Parameters<typeof import('../sync/content-sync').exportReadingPointEvents>[0] &
    Parameters<typeof import('../sync/store').readingPointCardIds>[0];
  receive: Parameters<typeof import('../sync/content-sync').exchangeReadingPoints>[0];
};
type NestedServices = {
  deckSync: Services['repository']['deckSync'];
  nodes: Services['repository']['nodes'];
  reading: Services['repository']['reading'];
  zones: Services['repository']['zones'];
  syncData: Services['repository']['sync'];
  catalogData: Services['repository']['catalog'];
};
type Methods = { [K in keyof Services]?: Exclude<ServiceKeys<K>, 'query' | 'contentAssets' | 'contentJournal'> } & {
  [K in keyof NestedServices]?: keyof NestedServices[K];
} & { points?: keyof PointStores };
type NestedAccess<T> = {
  readonly [K in keyof T & keyof NestedServices as K extends 'syncData'
    ? 'sync'
    : K extends 'catalogData'
      ? 'catalog'
      : K]: Readonly<Pick<NestedServices[K], T[K] & keyof NestedServices[K]>>;
};
export type WorkerAccess<T extends Methods> = {
  readonly [K in keyof T & keyof Services]: Readonly<Pick<Services[K], T[K] & keyof Services[K]>>;
} & (keyof T & keyof NestedServices extends never ? unknown : { readonly repository: NestedAccess<T> }) &
  ('points' extends keyof T ? { readonly repository: PointStores[T['points'] & keyof PointStores] } : unknown);

export type WorkerHandlers<T extends { [K in keyof T]: Methods & Record<Exclude<keyof T[K], keyof Methods>, never> }> =
  {
    [K in keyof T]: WorkerActionHandler<WorkerAccess<T[K]>>;
  };
export type WorkerActionHandler<C> = (ctx: C, payload: unknown, body: UnknownObject) => unknown | Promise<unknown>;

export function asStr(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export type { Anchor, Material };
