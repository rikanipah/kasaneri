/** 结构冲突按分区（待办 / 体系 / 记忆）归类，并按待裁决对象去重统计四类冲突数量。 */
import { t } from '../../core/i18n';
import { planStructureSections } from '../../core/sync-conflict-counts';
import { summarizeConflicts } from '../../core/sync-conflict-counts';
import type { SettingsConflict, SyncConflictItem, SyncStructureConflict } from '../../core/model';

export type StructureSectionId = 'todo' | 'system' | 'memory';

/** 四类冲突的待裁决对象数：卡片内容按卡、结构按分区、排程按卡、设置按全局与各牌组。 */
export type ConflictCounts = { content: number; structure: number; schedule: number; settings: number };

export type ContentConflictItem = Extract<SyncConflictItem, { kind: 'content' }>;
export type ScheduleConflictItem = Extract<SyncConflictItem, { kind: 'schedule' }>;

/** 结构记录可能带的分区标记（partition 与运行时分区的口径一致，section 为兼容别名）；缺失时旧记录一律只归入待办分区。 */
type StructureConflictRecord = SyncStructureConflict & { partition?: unknown; section?: unknown };

const SECTION_LABELS: Readonly<Record<StructureSectionId, { zone: () => string; tree: () => string }>> = {
  todo: { zone: () => t('待办区'), tree: () => t('待办树') },
  system: { zone: () => t('体系区'), tree: () => t('体系树') },
  memory: {
    zone: () => t('记忆区'),
    tree: () => t('记忆树'),
  },
};

export type StructureSection = {
  id: StructureSectionId;
  zone: () => string;
  tree: () => string;
  items: SyncStructureConflict[];
};

/** 四类冲突按待裁决对象计数，复用共享口径：内容/排程按卡、结构按分区、设置按全局整套与各牌组。 */
export function countConflictItems(
  items: readonly SyncConflictItem[],
  settings: readonly SettingsConflict[],
): ConflictCounts {
  const { content, structure, schedule, settings: settingCount } = summarizeConflicts(items, settings);
  return { content, structure, schedule, settings: settingCount };
}

/** 结构按分区归类：由共享 Rust 单批判定，旧结构记录只属于待办，不推测其他分区。 */
export function structureSectionOf(item: SyncStructureConflict): StructureSectionId {
  return planStructureSections([item as StructureConflictRecord])[0] ?? 'todo';
}

/** 固定返回待办、体系、记忆三个分区入口，未命中的分区列表为空，不补造任何数据。 */
export function groupStructureSections(items: readonly SyncStructureConflict[]): StructureSection[] {
  const ids = planStructureSections(items as readonly StructureConflictRecord[]);
  const sections: StructureSection[] = (['todo', 'system', 'memory'] as const).map(id => ({
    id,
    ...SECTION_LABELS[id],
    items: [],
  }));
  items.forEach((item, index) => {
    const section = sections.find(entry => entry.id === (ids[index] ?? 'todo'));
    section?.items.push(item);
  });
  return sections;
}

export function splitConflictItems(items: readonly SyncConflictItem[]) {
  const content: ContentConflictItem[] = [];
  const structure: SyncStructureConflict[] = [];
  const schedule: ScheduleConflictItem[] = [];
  for (const item of items) {
    if (item.kind === 'content') content.push(item);
    else if (item.kind === 'structure') structure.push(item);
    else if (item.kind === 'schedule') schedule.push(item);
  }
  return { content, structure, schedule };
}

export type StructurePanelDeps = {
  host: HTMLElement;
  hint: (text: string) => HTMLElement;
  makeRow: (title: string, subs: Array<{ text: string; warn?: boolean }>, onOpen?: () => void) => HTMLElement;
  reasonText: (reason: string) => string;
  openConflicts: (nodeId?: string) => void;
};

export type StructurePanel = { render: (items: readonly SyncStructureConflict[]) => void };

/**
 * 结构冲突面板：先显示待办 / 体系 / 记忆三个分区入口，点击某个分区后才展示该分区的记录，
 * 不同时展示三个分区。当前只渲染后端实际返回的记录，不伪造整棵树或其他分区数据。
 */
export function createStructurePanel(deps: StructurePanelDeps): StructurePanel {
  let selected: StructureSectionId | undefined;
  const render = (items: readonly SyncStructureConflict[]) => {
    deps.host.replaceChildren();
    const sections = groupStructureSections(items);
    const box = document.createElement('div');
    box.className = 'conflict-group conflict-structure';
    const title = document.createElement('div');
    title.className = 'sync-topbar';
    const heading = document.createElement('strong');
    const active = sections.filter(section => section.items.length > 0).length;
    heading.textContent = `${t('结构冲突')} (${active})`;
    title.append(heading);
    const entries = document.createElement('div');
    entries.className = 'conflict-structure-sections';
    const data = document.createElement('div');
    data.className = 'conflict-structure-data';
    const buttons: HTMLButtonElement[] = [];
    const showSelected = () => {
      data.replaceChildren();
      const section = selected && sections.find(entry => entry.id === selected);
      if (!section) return;
      if (!section.items.length) {
        data.append(deps.hint(t('没有待处理的结构冲突。')));
        return;
      }
      const list = document.createElement('div');
      list.className = 'conflict-list';
      for (const item of section.items) {
        const subs: Array<{ text: string; warn?: boolean }> = [{ text: deps.reasonText(item.reason) }];
        if (item.reason === 'children' && item.ids.length) {
          const names = item.blockingCards?.map(card => card.title || card.id) ?? item.ids.slice(0, 5);
          subs.push({ text: t('阻止删除的子卡（{0} 张）：{1}', item.ids.length, names.join('、')), warn: true });
        }
        list.append(deps.makeRow(item.title || item.nodeId, subs, () => deps.openConflicts(item.nodeId)));
      }
      data.append(list);
    };
    for (const section of sections) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'conflict-structure-section';
      button.setAttribute('data-section', section.id);
      button.setAttribute('aria-pressed', String(section.id === selected));
      button.textContent = `${section.zone()} → ${section.tree()}`;
      button.onclick = () => {
        selected = section.id;
        for (const entry of buttons) entry.setAttribute('aria-pressed', String(entry === button));
        showSelected();
      };
      buttons.push(button);
      entries.append(button);
    }
    box.append(title, entries, data);
    deps.host.append(box);
    showSelected();
  };
  return { render };
}
