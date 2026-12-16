/** 分配全库空白卡片编号。标题是持久数据，切换界面语言不改变编号空间。 */
import { titleFrom } from '../core/card';
import { t } from '../core/i18n';
import type { CreateInput, NodeInput, Repository } from '../core/model';

type TitleStore = Pick<Repository, 'query'>;
const label = (number: number) => '空白卡片(' + number + ')';

// 按数值顺序读取存活卡的局部索引。只识别标准十进制标题，跳过重复号和相似手写标题。
function blankTitles(db: TitleStore, count: number, reserved?: ReadonlySet<string>): string[] {
  const titles: string[] = [];
  let next = 1;
  function fill(stop: number) {
    while (next < stop && titles.length < count) {
      const title = label(next++);
      if (!reserved?.has(title)) titles.push(title);
    }
  }
  const rows = db
    .query(`SELECT title FROM nodes
      WHERE deleted_at IS NULL AND kind<>'folder' AND title GLOB '空白卡片([1-9]*)'
      ORDER BY CAST(substr(title,6) AS INTEGER)`)
    .iterate();
  for (const row of rows) {
    const title = String(row.title);
    const number = Number(title.slice(5, -1));
    if (!Number.isSafeInteger(number) || number < next || title !== label(number)) continue;
    fill(number);
    if (titles.length === count) return titles;
    next = number + 1;
  }
  fill(Infinity);
  return titles;
}

export function nextBlankTitle(repository: TitleStore, reserved?: ReadonlySet<string>): string {
  return blankTitles(repository, 1, reserved)[0]!;
}

// 批量导入在首次插入时统一预留同批手工名称，避免后到的手动标题与先到的空白卡重号。
export function importTitles(db: TitleStore, nodes: NodeInput[], insert: (node: NodeInput) => void) {
  let names: string[] | undefined;
  let index = 0;
  return (node: NodeInput) => {
    if (node.kind === 'folder' || node.title?.trim()) return insert(node);
    if (!names) {
      const reserved = new Set<string>();
      let count = 0;
      for (const row of nodes) {
        if (row.kind === 'folder') continue;
        if (row.title?.trim()) reserved.add(row.title);
        else count++;
      }
      names = blankTitles(db, count, reserved);
    }
    insert({ ...node, title: names[index++]! });
  };
}

export function creationTitle(db: TitleStore, input: CreateInput, content: string, numbered: boolean): string {
  const title = input.title?.trim();
  if (title) return title;
  const plain = content.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[[^\]]*asset:[^\]]*\]/g, ' ');
  if (numbered && input.kind !== 'folder') return plain.trim() ? titleFrom(plain) : nextBlankTitle(db);
  const fromText = titleFrom(plain);
  if (fromText !== t('未命名')) return fromText;
  return input.kind === 'material' ? t('未命名提取') : input.kind === 'cloze' ? t('未命名检测卡') : t('未命名主题');
}
