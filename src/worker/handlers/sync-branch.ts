/** 共享库整枝变更。前台传入编辑保护名单，后台独占租约没有编辑窗口。 */
import { t } from '../../core/i18n';
import type { ContentJournal } from '../../sync/content-sync';
import type { WorkerActionHandler, WorkerAccess } from '../context';

type BranchAction<K extends 'trashRestore' | 'trashDeleteBranch'> = WorkerActionHandler<
  WorkerAccess<{ directory: 'invalidate'; study: 'hierarchyChanged'; repository: K }> & {
    readonly ops: { contentJournal(): Pick<ContentJournal, 'branchGuard'> };
  }
>;
export const BRANCH_HANDLERS: {
  syncDeleteBranch: BranchAction<'trashDeleteBranch'>;
  syncRestoreBranch: BranchAction<'trashRestore'>;
} = {
  syncDeleteBranch: async (ctx, _payload, { node, items, protectedIds = [] }) => {
    if (
      typeof node !== 'string' &&
      (!Array.isArray(node) ||
        !Array.isArray(items) ||
        node.length > items.length ||
        !node.every(id => typeof id === 'string' && id))
    )
      throw Error(t('收到无效的卡片版本。'));
    if (Array.isArray(items) && Array.isArray(protectedIds)) {
      const locked = new Set(protectedIds);
      if (items.some(item => locked.has(item?.id))) return { reason: 'editing' };
    }
    const result = ctx.repository.trashDeleteBranch(node, ctx.ops.contentJournal().branchGuard(items, protectedIds));
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    return result;
  },
  syncRestoreBranch: async (ctx, _payload, body) => {
    const { node, deletedAt, items, protectedIds = [] } = body;
    if (
      typeof node !== 'string' ||
      !node ||
      typeof deletedAt !== 'number' ||
      !Number.isSafeInteger(deletedAt) ||
      !Array.isArray(items) ||
      !items.some(item => item?.id === node)
    )
      throw Error(t('收到无效的卡片版本。'));
    const journal = ctx.ops.contentJournal();
    ctx.repository.trashRestore(node, {
      deletedAt,
      verify: journal.branchGuard(items, protectedIds).restore,
    });
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    return { restored: node, count: items.length };
  },
};
