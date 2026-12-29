/** Worker 节点、目录树、标签与元数据动作处理器。 */
import { documentStamp } from '../../content/anchors';
import { callRustDomain } from '../../core/rust-core';
import { dayStartMs } from '../../core/study-day';
import { t } from '../../core/i18n';
import type { NodeMetadata } from '../../core/model';
import { splitTags } from '../../core/tags';
import {
  invalidStudyRequest,
  readCreateMemoryChild,
  readCreateRequest,
  readRenameRequest,
  studyRecord,
  validStudyId,
} from '../../data/contracts';
import type { writeDirectoryMove } from '../../data/directory-moves';
import { withMoveCancelCheck } from '../../data/directory-moves-cancel';
import type { DirectoryProjection } from '../../folders/directory';
import { asStr, type WorkerHandlers, type WorkerActionHandler, type WorkerAccess } from '../context';
import { cancellableWrite } from './cancellable-write';

type SeedFlag = { readonly repository: { setSetting(key: 'studySeededV3', value: true): void } };
type CardKey = `${'highlights' | 'cardSplit' | 'cardReadingPoints' | 'cardViewState'}:${string}`;
type CardContext = WorkerAccess<{
  repository: 'getNodeForEditor' | 'anchors';
  study: 'nodeState';
}> & { readonly repository: { getSetting(key: CardKey): unknown } };
type DiaryContext = WorkerAccess<{
  repository: 'transaction' | 'getNode' | 'create';
  nodes: 'diaryChild';
  study: 'register' | 'hierarchyChanged' | 'config';
  directory: 'invalidate';
  ops: 'scheduleFtsFlush';
}> &
  SeedFlag & {
    readonly repository: {
      getSetting(key: `diaryDay:${string}`): unknown;
      setSetting(key: `diaryDay:${string}`, value: string): void;
    };
  };
type Creation = WorkerAccess<{
  repository: 'transaction';
  study: 'register' | 'invalidate';
  directory: 'invalidate';
  ops: 'scheduleFtsFlush';
}> &
  SeedFlag;
type CreateContext = Creation &
  WorkerAccess<{
    repository: 'getNode' | 'create' | 'move';
    zones: 'moveCards';
    study: 'verifyReading' | 'hierarchyChanged' | 'refresh';
    relations: 'addPrerequisite';
  }>;
type ChildContext = Creation & WorkerAccess<{ relations: 'createChild' }>;
type MoveAction = Parameters<typeof writeDirectoryMove>[1];
type MoveContext<A extends MoveAction> = WorkerAccess<{ directory: 'invalidate'; study: 'hierarchyChanged' }> & {
  readonly ops: { readonly writeDirectoryMove: (action: A, payload: unknown) => ReturnType<typeof writeDirectoryMove> };
};
export const NODE_HANDLERS: WorkerHandlers<{
  info: { repository: 'info' };
  children: { directory: 'children' };
  directoryBranches: { directory: 'branches' };
  directoryPath: { directory: 'path' };
  folders: { repository: 'folders' };
  get: { repository: 'getNode' };
  removalRoots: { directory: 'removalRoots' };
  path: { repository: 'path' };
  rename: { repository: 'getNode' | 'rename'; study: 'invalidate' | 'hierarchyChanged'; directory: 'invalidate' };
  search: { repository: 'search' };
  cardTags: { nodes: 'cardTags' };
  laterCount: { reading: 'laterCount' };
  leechCount: { study: 'leechLapses' };
  addCardTag: { repository: 'transaction'; study: 'setCardTag'; directory: 'invalidate' };
  removeCardTag: { study: 'setCardTag'; directory: 'invalidate' };
  nodeMetadata: { repository: 'setNodeMetadata' };
  folderCounts: { study: 'folderCounts' | 'folderCountSummary' };
  reviewDeckCounts: { study: 'reviewDeckCounts' };
}> & {
  create: WorkerActionHandler<CreateContext>;
  createMemoryChild: WorkerActionHandler<ChildContext>;
  openCard: WorkerActionHandler<CardContext>;
  openDiary: WorkerActionHandler<DiaryContext>;
} & { [A in MoveAction]: WorkerActionHandler<MoveContext<A>> } = {
  info: ctx => ctx.repository.info(),
  children: (ctx, _payload, body) => ctx.directory.children(body as Parameters<DirectoryProjection['children']>[0]),
  directoryBranches: (ctx, _payload, body) =>
    ctx.directory.branches(
      body.types as Parameters<DirectoryProjection['branches']>[0],
      body.maxNodes as number | undefined,
    ),
  directoryPath: (ctx, _payload, body) =>
    ctx.directory.path(asStr(body.id), body.types as Parameters<DirectoryProjection['path']>[1]),
  folders: ctx => ctx.repository.folders(),
  get: (ctx, _payload, body) => ctx.repository.getNode(asStr(body.id)),
  removalRoots: (ctx, _payload, body) => {
    if (!Array.isArray(body.ids) || body.ids.length > 10000 || !body.ids.every(validStudyId))
      throw Error(t('无效请求。'));
    return ctx.directory.removalRoots(body.ids);
  },
  openCard: (ctx, _payload, body) => {
    const openId = String(body.id || '');
    const opened = ctx.repository.getNodeForEditor(openId);
    if (opened && body.light === true) {
      return { note: opened, anchors: [], highlights: null, cardSplit: null, flags: null };
    }
    if (!opened) return null;
    let anchors = ctx.repository.anchors(openId);
    if (anchors.length > 256) {
      const qStamp = documentStamp(opened.content);
      const aStamp = opened.answer ? documentStamp(opened.answer) : '';
      anchors = anchors.map(entry => {
        const targetStamp = (entry.anchor.section ?? 'question') === 'answer' ? aStamp : qStamp;
        if (entry.anchor.ranges?.length && entry.anchor.stamp === targetStamp) {
          return { id: entry.id, anchor: { ...entry.anchor, prefix: '', suffix: '' } };
        }
        return entry;
      });
    }
    return {
      note: opened,
      anchors,
      highlights: ctx.repository.getSetting(`highlights:${openId}`) ?? null,
      cardSplit: ctx.repository.getSetting(`cardSplit:${openId}`) ?? null,
      flags: ctx.study.nodeState(openId),
      readingPoints: ctx.repository.getSetting(`cardReadingPoints:${openId}`) ?? null,
      viewState: ctx.repository.getSetting(`cardViewState:${openId}`) ?? null,
    };
  },
  path: (ctx, _payload, body) => ctx.repository.path(asStr(body.id)),
  openDiary: async (ctx, payload) => {
    if (payload !== undefined) invalidStudyRequest();
    const now = new Date(dayStartMs(Date.now(), ctx.study.config().settings.actualDayStartHour));
    const pad = (n: number) => String(n).padStart(2, '0');
    const title = [now.getUTCFullYear(), pad(now.getUTCMonth() + 1), pad(now.getUTCDate())].join('-');
    const repo = ctx.repository;
    const result = repo.transaction(() => {
      const key = `diaryDay:${title}` as const;
      const target = repo.getSetting(key);
      const live = typeof target === 'string' ? repo.getNode(target) : null;
      if (live && callRustDomain<string | null>('diaryTarget', { liveId: live.id })) {
        return { node: live, created: false, folderCreated: false };
      }
      const defaultParent = repo.getNode('folder:unfiled')?.kind === 'folder' ? 'folder:unfiled' : null;
      let folder = repo.nodes.diaryChild(defaultParent, '日记', 'folder');
      const folderCreated = !folder;
      if (!folder) {
        folder = repo.create({ kind: 'folder', parentId: defaultParent, title: '日记' }).node;
        ctx.study.register(folder.id);
      }
      const { node } = repo.create({ kind: 'topic', parentId: folder.id, title }, undefined, true);
      repo.setSetting(key, node.id);
      ctx.study.register(node.id);
      repo.setSetting('studySeededV3', true);
      return { node, created: true, folderCreated };
    });
    if (result.created) {
      ctx.directory.invalidate();
      if (result.folderCreated) await ctx.study.hierarchyChanged();
      ctx.ops.scheduleFtsFlush();
    }
    return result;
  },
  create: async (ctx, payload) => createNode(ctx, payload),
  createMemoryChild: async (ctx, payload) => {
    const input = readCreateMemoryChild(payload);
    const created = ctx.repository.transaction(() => {
      const created = ctx.relations.createChild(input.id, input.title.trim(), input.kind);
      ctx.study.register(created.node.id);
      ctx.repository.setSetting('studySeededV3', true);
      return created;
    });
    ctx.directory.invalidate();
    ctx.ops.scheduleFtsFlush();
    return created;
  },
  rename: async (ctx, payload) => {
    const input = readRenameRequest(payload);
    const folder = ctx.repository.getNode(input.id)?.kind === 'folder';
    const result = ctx.repository.rename(input.id, input.title);
    if (folder) {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    } else ctx.study.invalidate();
    return result;
  },
  move: async (ctx, payload) => moveNode(ctx, 'move', payload),
  restoreMove: async (ctx, payload) => moveNode(ctx, 'restoreMove', payload),
  moveCards: async (ctx, payload, body) => {
    const change = cancellableWrite(body.cancelBuffer, check =>
      ctx.ops.writeDirectoryMove('moveCards', withMoveCancelCheck(payload, check)),
    );
    if (!change) return { moved: [], order: [], affectedParents: [] };
    if (change.affectedParents.length) {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    }
    return change;
  },
  restoreMovedCards: async (ctx, payload) => moveNode(ctx, 'restoreMovedCards', payload),
  moveAsParent: async (ctx, payload) => moveNode(ctx, 'moveAsParent', payload),
  restoreParentMove: async (ctx, payload) => moveNode(ctx, 'restoreParentMove', payload),
  placeDirectCards: async (ctx, payload) => moveNode(ctx, 'placeDirectCards', payload),
  undoDirectCards: async (ctx, payload) => moveNode(ctx, 'undoDirectCards', payload),
  search: (ctx, _payload, body) =>
    ctx.repository.search(asStr(body.query), body.kind === 'cloze' || body.kind === 'material' ? body.kind : undefined),
  cardTags: (ctx, _payload, body) => ctx.repository.nodes.cardTags(String(body.id)),
  laterCount: (ctx, _payload, body) => {
    if (!validStudyId(body.id)) invalidStudyRequest();
    return ctx.repository.reading.laterCount(body.id);
  },
  leechCount: (ctx, _payload, body) => ctx.study.leechLapses(String(body.id)),
  addCardTag: (ctx, payload) => {
    if (!studyRecord(payload) || !validStudyId(payload.id) || typeof payload.tag !== 'string') invalidStudyRequest();
    const cardId = payload.id;
    const tags = splitTags(payload.tag);
    if (tags.length)
      ctx.repository.transaction(() => {
        for (const tag of tags) ctx.study.setCardTag(cardId, tag, true);
      });
    if (tags.includes('hold')) ctx.directory.invalidate();
    return tags.length;
  },
  removeCardTag: (ctx, payload) => {
    if (!studyRecord(payload) || !validStudyId(payload.id) || typeof payload.tag !== 'string' || !payload.tag.trim())
      invalidStudyRequest();
    ctx.study.setCardTag(payload.id, payload.tag, false);
    if (payload.tag.trim() === 'hold') ctx.directory.invalidate();
    return true;
  },
  nodeMetadata: (ctx, payload) => {
    if (!studyRecord(payload) || typeof payload.id !== 'string' || !studyRecord(payload.patch))
      throw Error(t('元数据无效。'));
    const patch = payload.patch;
    if (JSON.stringify(patch).length > 8192) throw Error(t('元数据过大。'));
    if (patch.launch !== undefined && patch.launch !== null) {
      const launch = patch.launch as { command?: unknown; args?: unknown; cwd?: unknown };
      if (typeof launch !== 'object' || Array.isArray(launch)) throw Error(t('启动配置无效。'));
      if (typeof launch.command !== 'string' || !launch.command.trim() || launch.command.length > 512)
        throw Error(t('启动命令无效。'));
      if (
        launch.args !== undefined &&
        (!Array.isArray(launch.args) ||
          launch.args.length > 20 ||
          launch.args.some(value => typeof value !== 'string' || value.length > 512))
      )
        throw Error(t('启动参数无效。'));
      if (launch.cwd !== undefined && (typeof launch.cwd !== 'string' || launch.cwd.length > 1024))
        throw Error(t('工作目录无效。'));
    }
    return ctx.repository.setNodeMetadata(payload.id, patch as NodeMetadata);
  },
  folderCounts: (ctx, _payload, body) => {
    const { readingFolderId } = body;
    if (readingFolderId === undefined) return ctx.study.folderCounts();
    if (readingFolderId !== null && !validStudyId(readingFolderId)) invalidStudyRequest();
    return ctx.study.folderCountSummary(readingFolderId);
  },
  reviewDeckCounts: ctx => ctx.study.reviewDeckCounts(),
};

async function createNode(ctx: CreateContext, payload: unknown) {
  const createInput = readCreateRequest(payload);
  const { prerequisite, wrapId, readingSession } = createInput;
  const created = ctx.repository.transaction(() => {
    const directSourceId = (() => {
      if (createInput.kind === 'folder') return null;
      if (createInput.sourceId) return createInput.sourceId;
      if (createInput.wrapId) return createInput.wrapId;
      if (createInput.parentId) {
        const parent = ctx.repository.getNode(createInput.parentId);
        if (parent && parent.kind !== 'folder') return parent.id;
      }
      return null;
    })();
    if (readingSession) {
      if (!directSourceId) throw Error(t('复习会话已改变。'));
      ctx.study.verifyReading(directSourceId, readingSession);
    }
    if (prerequisite !== undefined) {
      if (prerequisite !== 'child' && prerequisite !== 'parent') throw Error(t('先修设置无效。'));
      if (
        createInput.kind !== 'cloze' ||
        typeof createInput.sourceId !== 'string' ||
        ctx.repository.getNode(createInput.sourceId)?.kind !== 'cloze'
      )
        throw Error(t('请选择检测卡。'));
      if (
        !(
          typeof createInput.from === 'number' &&
          typeof createInput.to === 'number' &&
          createInput.to > createInput.from
        )
      )
        throw Error(t('选区无效。'));
    }
    const created = ctx.repository.create(createInput);
    if (createInput.systemFolderId)
      ctx.repository.zones.moveCards('system', [created.node.id], createInput.systemFolderId);
    if (wrapId !== undefined) {
      const wrapped = typeof wrapId === 'string' ? ctx.repository.getNode(wrapId) : null;
      if (
        !wrapped ||
        wrapped.kind === 'folder' ||
        created.node.kind === 'folder' ||
        wrapped.parentId !== created.node.parentId
      )
        throw Error(t('卡片位置已变化，请重试。'));
      ctx.repository.move(wrapId, created.node.id, undefined, undefined, true);
    }
    ctx.study.register(created.node.id, createInput.reviewDeckId);
    if (prerequisite && createInput.sourceId)
      ctx.relations.addPrerequisite(createInput.sourceId, created.node.id, prerequisite);
    ctx.repository.setSetting('studySeededV3', true);
    return created;
  });
  ctx.directory.invalidate();
  if (prerequisite) ctx.study.invalidate(true);
  if (wrapId || created.node.kind === 'folder') await ctx.study.hierarchyChanged();
  ctx.ops.scheduleFtsFlush();
  const study = readingSession ? (ctx.study.refresh('reading') ?? undefined) : undefined;
  return study ? { ...created, study } : created;
}

async function moveNode<A extends MoveAction>(ctx: MoveContext<A>, action: NoInfer<A>, payload: unknown) {
  const change = ctx.ops.writeDirectoryMove(action, payload);
  if (change.affectedParents.length) {
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
  }
  return change;
}
