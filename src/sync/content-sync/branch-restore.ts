import type { Repository } from '../../core/model';
import { t } from '../../core/i18n';
import { readLocalVersionIds } from '../store';
import { intactImages, inspectDeletionHistory } from './content-deletion';
import { isVersionId, matchesCapturedContent, type ContentVersion } from './content-versions';

// 在回收站写事务内核对完整成员集。任一版本、正文或历史不符，整批回滚。
export function branchGuard(
  repository: Repository,
  items: unknown,
  protectedIds: unknown,
  inspect: (id: string) => { heads: ContentVersion[]; missing: unknown[] },
  read: (id: string) => ContentVersion | undefined,
  capture: (id: string, publish: boolean) => ContentVersion | null,
) {
  const reject = () => Error(t('收到无效的卡片版本。'));
  if (!Array.isArray(items) || !Array.isArray(protectedIds)) throw reject();
  const count = items.length;
  const expected = new Map(items.map(item => [item?.id, item]));
  const locked = new Set(protectedIds);
  function verify(ids: string[], mode: 'restore' | 'delete' | 'retry') {
    if (count !== ids.length || expected.size !== ids.length) throw reject();
    for (const id of ids) {
      const item = expected.get(id);
      const local = readLocalVersionIds(repository, id);
      const { heads, missing } = inspect(id);
      if (
        !item ||
        locked.has(id) ||
        !isVersionId(item.version) ||
        !isVersionId(item.historyDigest) ||
        missing.length ||
        heads.length !== 1 ||
        local?.version_id !== heads[0].id ||
        local?.applied_version_id !== heads[0].id ||
        inspectDeletionHistory(repository, id, item.historyDigest) !== 'ok'
      )
        throw reject();
      const head = heads[0];
      if (mode === 'retry') {
        if (head.value !== null || head.parents.length !== 1 || head.parents[0] !== item.version) throw reject();
        continue;
      }
      if (head.id !== item.version) throw reject();
      if (mode === 'delete') {
        if (
          !head.value ||
          head.value.sourceId ||
          head.value.anchor ||
          !intactImages(repository, head.value) ||
          capture(id, false)
        )
          throw reject();
        continue;
      }
      if (head.value !== null) throw reject();
      const parent = heads[0].parents.length === 1 ? read(heads[0].parents[0]) : undefined;
      const next = capture(id, true);
      if (!parent?.value || !next?.value || !matchesCapturedContent(id, parent, next.value)) throw reject();
      if (next.parents.length !== 1 || next.parents[0] !== item.version) throw reject();
    }
  }
  return {
    restore: (ids: string[]) => verify(ids, 'restore'),
    verify: (ids: string[], retry: boolean) => verify(ids, retry ? 'retry' : 'delete'),
    publish(ids: string[]) {
      for (const id of ids) {
        const next = capture(id, true);
        if (!next || next.value !== null || next.parents.length !== 1 || next.parents[0] !== expected.get(id).version)
          throw reject();
      }
    },
  };
}
