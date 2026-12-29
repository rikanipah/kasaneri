/** 快捷键默认配置、历史迁移、规范化与键盘事件解析。 */
import { t } from '../core/i18n';

export type CommandId =
  | 'extract'
  | 'cloze'
  | 'blank'
  | 'parentTopic'
  | 'parentCloze'
  | 'parentExtract'
  | 'relatedCard'
  | 'showAnswer'
  | 'again'
  | 'hard'
  | 'good'
  | 'easy'
  | 'readDone'
  | 'readLater'
  | 'readSoon'
  | 'readDismiss'
  | 'enrollCard'
  | 'stopCard'
  | 'pauseReview'
  | 'buryCard'
  | 'buryReadingCard'
  | 'navBack'
  | 'navForward'
  | 'editCard'
  | 'undoReview'
  | 'search'
  | 'cardTags'
  | 'save'
  | 'rename'
  | 'settings'
  | 'shortcuts'
  | 'toggleDirectory'
  | 'clearDirectorySelection'
  | 'browse'
  | 'toggleReading'
  | 'newTopic'
  | 'newExtract'
  | 'newCloze'
  | 'newFolder'
  | 'cardInfo'
  | 'statistics'
  | 'deleteCurrentCard'
  | 'restoreDeleted'
  | 'moveTo'
  | 'undoMove'
  | 'priorityUp'
  | 'priorityDown'
  | 'toggleHighlightAll'
  | 'toggleHighlightExtract'
  | 'toggleHighlightCloze'
  | 'toggleHighlightReadingPoint'
  | 'addReadingPoint'
  | 'nextCard'
  | 'previousCard'
  | 'revealInTree'
  | 'collapseAll'
  | 'openInWindow'
  | 'recordForgotten'
  | 'bold'
  | 'italic';

export const COMMANDS: Array<{
  id: CommandId;
  name: string;
  key: string;
  scope: 'global' | 'editor' | 'card' | 'reading';
}> = [
  { id: 'extract', name: '新建直属子提取卡', key: 'Alt+D', scope: 'global' },
  { id: 'cloze', name: '新建直属子检测卡', key: 'Alt+S', scope: 'global' },
  { id: 'blank', name: '新建直属子主题', key: 'Alt+A', scope: 'global' },
  { id: 'toggleReading', name: '进入／退出待办队列', key: 'Alt+L', scope: 'global' },
  { id: 'toggleDirectory', name: '收起／展开待办树', key: 'Ctrl+Shift+L', scope: 'global' },
  { id: 'clearDirectorySelection', name: '取消待办树和关联树选中', key: 'Alt+0', scope: 'global' },
  { id: 'browse', name: '浏览卡片', key: 'Ctrl+Shift+B', scope: 'global' },
  { id: 'showAnswer', name: '显示答案', key: 'Space', scope: 'card' },

  { id: 'navBack', name: '返回上一个界面', key: 'Ctrl+Alt+ArrowLeft', scope: 'global' },
  { id: 'navForward', name: '前进到下一个界面', key: 'Ctrl+Alt+ArrowRight', scope: 'global' },

  { id: 'editCard', name: '编辑当前卡片', key: 'Alt+F', scope: 'card' },
  { id: 'stopCard', name: '留存判断（暂存点，复习和待办都不出现）', key: 'Shift+-', scope: 'card' },
  { id: 'buryCard', name: '记忆搁置', key: '=', scope: 'card' },
  { id: 'buryReadingCard', name: '待办搁置', key: 'Alt+=', scope: 'reading' },
  { id: 'pauseReview', name: '待办暂停（暂停复习，仍在待办）', key: 'Shift+1', scope: 'card' },
  { id: 'bold', name: '加粗', key: 'Ctrl+B', scope: 'editor' },
  { id: 'italic', name: '斜体', key: 'Ctrl+I', scope: 'editor' },
  { id: 'again', name: '重来', key: '1', scope: 'card' },
  { id: 'hard', name: '困难', key: '2', scope: 'card' },
  { id: 'good', name: '良好', key: '3', scope: 'card' },
  { id: 'easy', name: '简单', key: '4', scope: 'card' },

  { id: 'readDone', name: '材料：读完', key: 'Alt+1', scope: 'reading' },
  { id: 'readLater', name: '材料：稍后', key: 'Alt+2', scope: 'reading' },
  { id: 'readSoon', name: '材料：置于末尾', key: 'Alt+3', scope: 'reading' },
  { id: 'readDismiss', name: '材料：完成', key: 'Alt+4', scope: 'reading' },
  { id: 'enrollCard', name: '材料：加入复习', key: 'Alt+5', scope: 'reading' },
  { id: 'undoReview', name: '撤销上次复习', key: 'Ctrl+Z', scope: 'global' },
  { id: 'search', name: '快速查找', key: 'Ctrl+Shift+P', scope: 'global' },
  { id: 'cardTags', name: '卡片标签', key: 'Ctrl+P', scope: 'global' },
  { id: 'save', name: '保存', key: 'Ctrl+S', scope: 'global' },
  { id: 'rename', name: '修改显示名', key: 'F2', scope: 'global' },
  { id: 'deleteCurrentCard', name: '删除当前卡片（进垃圾桶）', key: 'Ctrl+Delete', scope: 'global' },
  { id: 'settings', name: '打开设置', key: 'Ctrl+,', scope: 'global' },
  { id: 'shortcuts', name: '修改快捷键', key: 'Ctrl+Shift+,', scope: 'global' },

  { id: 'newTopic', name: '新建主题', key: '', scope: 'global' },
  { id: 'newExtract', name: '新建提取', key: '', scope: 'global' },
  { id: 'newCloze', name: '新建检测卡', key: '', scope: 'global' },
  { id: 'newFolder', name: '新建文件夹', key: '', scope: 'global' },
  { id: 'cardInfo', name: '卡片信息', key: '', scope: 'global' },
  { id: 'statistics', name: '统计', key: '', scope: 'global' },
  { id: 'restoreDeleted', name: '恢复最近删除的卡片', key: '', scope: 'global' },
  { id: 'moveTo', name: '移至…（选择父级目录）', key: '', scope: 'global' },
  { id: 'undoMove', name: '撤销最近一次移动', key: '', scope: 'global' },
  { id: 'priorityUp', name: '优先度 +1（更容易抽到）', key: '', scope: 'global' },
  { id: 'priorityDown', name: '优先度 -1', key: '', scope: 'global' },
  { id: 'toggleHighlightAll', name: '显示/隐藏全部高亮', key: 'Ctrl+\\', scope: 'global' },
  { id: 'toggleHighlightExtract', name: '显示/隐藏提取高亮', key: '', scope: 'global' },
  { id: 'toggleHighlightCloze', name: '显示/隐藏检测卡高亮', key: '', scope: 'global' },
  { id: 'toggleHighlightReadingPoint', name: '显示/隐藏阅读点高亮', key: '', scope: 'global' },
  { id: 'addReadingPoint', name: '添加阅读点', key: '', scope: 'editor' },
  { id: 'nextCard', name: '浏览：下一张卡片', key: '', scope: 'global' },
  { id: 'previousCard', name: '浏览：上一张卡片', key: '', scope: 'global' },
  { id: 'revealInTree', name: '在待办树中定位当前卡片', key: 'Ctrl+Shift+F', scope: 'global' },
  { id: 'collapseAll', name: '折叠全部目录', key: '', scope: 'global' },
  { id: 'openInWindow', name: '在新窗口打开当前卡片', key: '', scope: 'global' },
  { id: 'recordForgotten', name: '记录遗忘（未到期，依赖调度预留）', key: '', scope: 'global' },

  { id: 'parentTopic', name: '新建直属父主题', key: '', scope: 'editor' },
  { id: 'parentCloze', name: '新建直属父检测卡', key: '', scope: 'editor' },
  { id: 'parentExtract', name: '新建直属父提取卡', key: '', scope: 'editor' },

  { id: 'relatedCard', name: '定向相关卡片', key: 'Alt+R', scope: 'editor' },
];
export type Shortcuts = Record<CommandId, string>;
export const DEFAULT_SHORTCUTS = Object.fromEntries(COMMANDS.map(command => [command.id, command.key])) as Shortcuts;

const LEGACY_SHORTCUTS: Partial<Record<CommandId, string | readonly string[]>> = {
  editCard: ['E', 'Alt+E'],
  stopCard: 'Shift+1',
  pauseReview: '',
};
const LEGACY_READING_KEYS: Partial<Record<CommandId, readonly string[]>> = {
  readDone: ['Space', '1'],
  readLater: ['2'],
  readSoon: ['1', '3'],
  readDismiss: ['0', '4'],
  enrollCard: ['5'],
};
function migrateShortcuts(result: Shortcuts): void {
  for (const command of COMMANDS) {
    if (LEGACY_READING_KEYS[command.id]?.includes(result[command.id])) {
      const next = DEFAULT_SHORTCUTS[command.id];
      result[command.id] = COMMANDS.some(
        other => other.id !== command.id && other.scope !== 'card' && result[other.id] === next,
      )
        ? ''
        : next;
    }
  }
  for (const [id, legacy] of Object.entries(LEGACY_SHORTCUTS) as Array<[CommandId, string | readonly string[]]>) {
    const keys = typeof legacy === 'string' ? [legacy] : legacy;
    if (keys.includes(result[id]) && DEFAULT_SHORTCUTS[id] !== result[id]) result[id] = DEFAULT_SHORTCUTS[id];
  }
}
export function canonicalShortcut(key: string): string {
  if (!key.trim()) return '';
  const parts = key.split('+').map(p => p.trim()),
    last = parts.pop() || '';
  const modifiers = new Set(parts.map(p => p.toLowerCase()));
  if (parts.some(p => !['ctrl', 'alt', 'shift', 'meta'].includes(p.toLowerCase()))) throw Error(t('快捷键格式无效。'));
  const normalized = last === ' ' ? 'Space' : last.length === 1 ? last.toUpperCase() : last;
  if (
    !/^(Space|Enter|Escape|Tab|Backspace|Delete|Arrow(?:Up|Down|Left|Right)|F(?:[1-9]|1[0-2])|[A-Z0-9])$/.test(
      normalized,
    ) &&
    ![',', '.', ';', '/', '-', '=', '[', ']', '`', "'", '\\'].includes(normalized)
  )
    throw Error(t('不支持这个快捷键。'));
  return [...['Ctrl', 'Alt', 'Shift', 'Meta'].filter(p => modifiers.has(p.toLowerCase())), normalized].join('+');
}
export function normalizeShortcuts(input: unknown, fromStorage = false): Shortcuts {
  const source =
    input && typeof input === 'object' && !Array.isArray(input)
      ? new Map(Object.entries(input))
      : new Map<string, unknown>();
  if (fromStorage && source.get('cardTags') === undefined && source.get('search') === 'Ctrl+P') source.delete('search');
  // 旧版保存全局设置时会连同整套默认键一起写入。只迁移未改过的完整组合。
  if (
    fromStorage &&
    source.get('parentShortcutVersion') === undefined &&
    source.get('parentTopic') === 'Alt+Q' &&
    source.get('parentCloze') === 'Alt+W' &&
    source.get('parentExtract') === 'Alt+E'
  ) {
    source.delete('parentTopic');
    source.delete('parentCloze');
    source.delete('parentExtract');
  }
  const migrateCreationKeys = fromStorage && source.get('creationShortcutVersion') !== 1;
  if (migrateCreationKeys) {
    if (source.get('extract') === 'Alt+A') source.delete('extract');
    if (source.get('blank') === 'Alt+D') source.delete('blank');
  }
  const result = { ...DEFAULT_SHORTCUTS };

  const deleteCardInput =
    source.get('deleteCurrentCard') !== undefined
      ? source.get('deleteCurrentCard')
      : source.get('deleteCard') === ''
        ? undefined
        : source.get('deleteCard');
  for (const command of COMMANDS) {
    const raw = command.id === 'deleteCurrentCard' ? deleteCardInput : source.get(command.id);
    if (raw !== undefined) {
      if (typeof raw !== 'string') throw Error(t('快捷键无效。'));
      result[command.id] = canonicalShortcut(raw);
    }
    const key = result[command.id];
    if (
      key &&
      (['global', 'editor'].includes(command.scope) || command.id === 'buryReadingCard') &&
      !key.includes('+') &&
      !/^F\d+$/.test(key)
    )
      throw Error(t('{0}需要组合键或功能键。', t(command.name)));
    if (key === 'Escape' || key === 'Tab') throw Error(t('请保留 Escape 和 Tab 用于界面导航。'));
  }
  migrateShortcuts(result);
  if (migrateCreationKeys) {
    for (const id of ['extract', 'blank'] as const) {
      if (
        source.get(id) === undefined &&
        COMMANDS.some(other => other.id !== id && source.get(other.id) !== undefined && result[other.id] === result[id])
      )
        result[id] = '';
    }
  }
  for (const command of COMMANDS) {
    if (
      command.scope === 'reading' &&
      source.get(command.id) === undefined &&
      COMMANDS.some(
        other => other.id !== command.id && other.scope !== 'card' && result[other.id] === result[command.id],
      )
    ) {
      result[command.id] = '';
    }
  }

  for (const id of ['parentTopic', 'parentCloze', 'parentExtract', 'relatedCard', 'toggleHighlightAll'] as const) {
    if (
      source.get(id) === undefined &&
      COMMANDS.some(other => other.id !== id && other.scope !== 'card' && result[other.id] === result[id])
    )
      result[id] = '';
  }
  for (const [id, raw] of [
    ['deleteCurrentCard', deleteCardInput],
    ['clearDirectorySelection', source.get('clearDirectorySelection')],
  ] as const) {
    if (raw === undefined && COMMANDS.some(command => command.id !== id && result[command.id] === result[id])) {
      result[id] = '';
    }
  }
  for (const id of ['search', 'cardTags'] as const) {
    if (source.get(id) === undefined && COMMANDS.some(other => other.id !== id && result[other.id] === result[id]))
      result[id] = '';
  }
  for (let i = 0; i < COMMANDS.length; i++)
    for (let j = 0; j < i; j++) {
      const a = COMMANDS[i],
        b = COMMANDS[j];
      const disjoint = (a.scope === 'card' && b.scope === 'reading') || (a.scope === 'reading' && b.scope === 'card');
      if (result[a.id] && result[a.id] === result[b.id] && !disjoint)
        throw Error(t('快捷键重复：{0} 与 {1}', t(a.name), t(b.name)));
    }
  return result;
}
export function shortcutFromEvent(event: {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}): string {
  if (['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'].includes(event.key)) return '';
  const punctuation: Record<string, string> = {
    Comma: ',',
    Period: '.',
    Semicolon: ';',
    Slash: '/',
    Minus: '-',
    Equal: '=',
    BracketLeft: '[',
    BracketRight: ']',
    Backquote: '`',
    Quote: "'",
    Backslash: '\\',
  };
  const key =
    event.code === 'Space'
      ? 'Space'
      : /^Key[A-Z]$/.test(event.code)
        ? event.code.slice(3)
        : /^Digit[0-9]$/.test(event.code)
          ? event.code.slice(5)
          : punctuation[event.code] || event.key;
  return [
    ...(event.ctrlKey ? ['Ctrl'] : []),
    ...(event.altKey ? ['Alt'] : []),
    ...(event.shiftKey ? ['Shift'] : []),
    ...(event.metaKey ? ['Meta'] : []),
    key.length === 1 ? key.toUpperCase() : key,
  ].join('+');
}
