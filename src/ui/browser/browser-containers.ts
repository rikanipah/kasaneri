/** 浏览侧栏容器选择撤回栈与多级容器快速创建（支持 / 与 :: 路径）。 */
import { t } from '../../core/i18n';
import type { FolderInfo } from '../../core/model';

export type BrowserZone = 'all' | 'main' | 'review' | 'system';

export function parseContainerPath(raw: string): string[] {
  return raw
    .trim()
    .split(/(?:::|\/)/u)
    .map(part => part.trim())
    .filter(Boolean);
}

/** 按 / 或 :: 逐级复用或创建多级文件夹/牌组/体系文件夹，返回最末级容器 ID。 */
export async function createContainerPath(
  zone: BrowserZone,
  rawPath: string,
  existing: ReadonlyArray<FolderInfo>,
): Promise<string | null> {
  const parts = parseContainerPath(rawPath);
  if (!parts.length) return null;
  const known = existing.map(item => ({ id: item.id, title: item.title, parentId: item.parentId }));
  let parentId: string | null = null;
  for (const title of parts) {
    const match = known.find(item => (item.parentId ?? null) === parentId && item.title === title);
    if (match) {
      parentId = match.id;
      continue;
    }
    if (zone === 'review' || zone === 'system') {
      const created: string | { id: string } = await window.reading.request<string | { id: string }>(
        'zoneCreateContainer',
        {
          zone,
          title,
          parentId,
        },
      );
      const id: string = typeof created === 'string' ? created : created?.id;
      if (!id) throw Error(t('目标位置不存在。'));
      known.push({ id, title, parentId });
      parentId = id;
    } else {
      const created: { node: { id: string } } = await window.reading.request<{ node: { id: string } }>('create', {
        kind: 'folder',
        parentId,
        title,
      });
      known.push({ id: created.node.id, title, parentId });
      parentId = created.node.id;
    }
  }
  return parentId;
}

export class ContainerHistory {
  private stack: Array<string | null> = [];

  push(previous: string | null): void {
    if (this.stack.length && this.stack[this.stack.length - 1] === previous) return;
    this.stack.push(previous);
    if (this.stack.length > 30) this.stack.shift();
  }

  pop(): { ok: true; value: string | null } | { ok: false } {
    if (!this.stack.length) return { ok: false };
    return { ok: true, value: this.stack.pop()! };
  }

  clear(): void {
    this.stack = [];
  }

  get canUndo(): boolean {
    return this.stack.length > 0;
  }
}
