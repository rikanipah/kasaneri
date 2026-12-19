/** 锚点层具名阅读点编辑器状态、显式动作命令与撤销原子恢复合同（与 attachmentField 彻底分离）。 */
import { invertedEffects, isolateHistory } from '@codemirror/commands';
import { StateEffect, StateField, type EditorState, type Extension, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet } from '@codemirror/view';
import { transformRanges, type AnchorRange, type DocumentChange } from '../../content/anchors';
import { attachmentCharacter } from '../../core/attachment-document';

export interface ReadingPointMark {
  readonly id: string;
  readonly name: string;
  readonly ranges: readonly AnchorRange[];
}

export interface ReadingPointLayerState {
  readonly points: readonly ReadingPointMark[];
  readonly visible: boolean;
  readonly flashingId: string | null;
}

export interface ReadingPointTarget {
  readonly state: EditorState;
  dispatch: (tr: Transaction) => void;
}

export interface AddReadingPointOptions {
  id?: string;
  name?: string;
  from?: number;
  to?: number;
}

function cloneRanges(ranges: readonly AnchorRange[]): AnchorRange[] {
  return ranges.map(range => ({ start: range.start, end: range.end }));
}

function clonePoints(points: readonly ReadingPointMark[]): ReadingPointMark[] {
  return points.map(point => ({ id: point.id, name: point.name, ranges: cloneRanges(point.ranges) }));
}

function sameRanges(left: readonly AnchorRange[], right: readonly AnchorRange[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i].start !== right[i].start || left[i].end !== right[i].end) return false;
  }
  return true;
}

function sameReadingPoints(left: readonly ReadingPointMark[], right: readonly ReadingPointMark[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i].id !== right[i].id || left[i].name !== right[i].name || !sameRanges(left[i].ranges, right[i].ranges)) {
      return false;
    }
  }
  return true;
}

/** 从段落开头提取默认阅读点名称并去除前导 Markdown 标记。 */
export function defaultReadingPointName(paragraphText: string, maxLength = 40): string {
  let text = paragraphText.replaceAll(attachmentCharacter, '').trim();
  let previous = '';
  while (text !== previous) {
    previous = text;
    text = text
      .replace(/^(?:>\s*)+/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .replace(/^(?:\*\*|__|~~|==|`+|\*|_)+/, '')
      .trimStart();
  }
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '阅读点';
  return normalized.length > maxLength ? normalized.slice(0, maxLength) : normalized;
}

export const addReadingPointEffect = StateEffect.define<ReadingPointMark>();
export const renameReadingPointEffect = StateEffect.define<{ id: string; name: string }>();
export const removeReadingPointEffect = StateEffect.define<string>();
export const restoreReadingPointsEffect = StateEffect.define<readonly ReadingPointMark[]>();
export const setReadingPointVisibilityEffect = StateEffect.define<boolean>();
export const flashReadingPointEffect = StateEffect.define<string | null>();

const EMPTY_LAYER: ReadingPointLayerState = {
  points: [],
  visible: true,
  flashingId: null,
};

function mapReadingPoints(points: readonly ReadingPointMark[], tr: Transaction): readonly ReadingPointMark[] {
  if (!tr.docChanged || !points.length) return points;
  const changes: DocumentChange[] = [];
  tr.changes.iterChanges((fromA, toA, fromB, toB) => {
    changes.push({ fromA, toA, fromB, toB });
  });
  if (!changes.length) return points;
  const mapped: ReadingPointMark[] = [];
  let changed = false;
  for (const point of points) {
    const nextRanges = transformRanges(point.ranges, changes);
    if (!nextRanges.length) {
      // 选中的短语被改写时，段落仍在就跟随替换内容。整段删除仍由编辑器历史恢复。
      const first = point.ranges[0];
      const last = point.ranges.at(-1);
      if (first && last && last.end <= tr.startState.doc.length) {
        const line = tr.startState.doc.lineAt(first.start);
        const replacement = changes.find(c =>
          c.fromA <= first.start && c.toA >= last.end && c.toB > c.fromB &&
          c.fromA >= line.from && c.toA <= line.to && (c.fromA > line.from || c.toA < line.to)
        );
        if (replacement)
          mapped.push({ ...point, ranges: [{ start: replacement.fromB, end: replacement.toB }] });
      }
      changed = true;
      continue;
    }
    if (sameRanges(point.ranges, nextRanges)) {
      mapped.push(point);
    } else {
      changed = true;
      mapped.push({ id: point.id, name: point.name, ranges: nextRanges });
    }
  }
  return changed ? mapped : points;
}

export const readingPointField = StateField.define<ReadingPointLayerState>({
  create: () => EMPTY_LAYER,
  update(value, tr) {
    let points = value.points;
    let visible = value.visible;
    let flashingId = value.flashingId;

    let restored: readonly ReadingPointMark[] | null = null;
    for (const effect of tr.effects) {
      if (effect.is(restoreReadingPointsEffect)) restored = effect.value;
    }

    if (restored !== null) {
      points = clonePoints(restored);
    } else {
      points = mapReadingPoints(points, tr);
    }

    for (const effect of tr.effects) {
      if (effect.is(addReadingPointEffect)) {
        const incoming = effect.value;
        if (!incoming.ranges.length) continue;
        const normalized: ReadingPointMark = {
          id: incoming.id,
          name: incoming.name,
          ranges: cloneRanges(incoming.ranges),
        };
        const existingIndex = points.findIndex(item => item.id === normalized.id);
        points =
          existingIndex >= 0
            ? points.map((item, idx) => (idx === existingIndex ? normalized : item))
            : [...points, normalized];
      } else if (effect.is(renameReadingPointEffect)) {
        const nextName = effect.value.name.trim();
        if (!nextName) continue;
        points = points.map(item => (item.id === effect.value.id ? { ...item, name: nextName } : item));
      } else if (effect.is(removeReadingPointEffect)) {
        points = points.filter(item => item.id !== effect.value);
      } else if (effect.is(setReadingPointVisibilityEffect)) {
        visible = effect.value;
      } else if (effect.is(flashReadingPointEffect)) {
        flashingId = effect.value;
      }
    }

    if (flashingId !== null && !points.some(item => item.id === flashingId)) {
      flashingId = null;
    }

    if (points === value.points && visible === value.visible && flashingId === value.flashingId) {
      return value;
    }
    return { points, visible, flashingId };
  },
});

const readingPointHistory = invertedEffects.of(tr => {
  const before = tr.startState.field(readingPointField, false)?.points;
  const after = tr.state.field(readingPointField, false)?.points;
  if (!before || !after || sameReadingPoints(before, after)) return [];
  return [restoreReadingPointsEffect.of(clonePoints(before))];
});

/** 正文阅读点高亮装饰：仅渲染 visibleReadingPoints 放行的条目，临时突出显示带 is-flashing。 */
export function buildReadingPointDecorations(state: EditorState): DecorationSet {
  const ranges = [];
  const flashing = flashingReadingPointId(state);
  const docLength = state.doc.length;
  for (const point of visibleReadingPoints(state)) {
    const className =
      point.id === flashing ? 'reading-point-highlight is-flashing' : 'reading-point-highlight';
    for (const range of point.ranges) {
      const from = Math.max(0, Math.min(docLength, range.start));
      const to = Math.max(from, Math.min(docLength, range.end));
      if (to > from) ranges.push(Decoration.mark({ class: className }).range(from, to));
    }
  }
  return Decoration.set(ranges, true);
}

/** 装配阅读点锚点层状态字段、历史撤销原子恢复扩展与正文高亮装饰。 */
export function readingPointExtension(
  initial?: Partial<ReadingPointLayerState>,
  onChange?: (points: readonly ReadingPointMark[]) => void,
): Extension {
  const field = initial
    ? readingPointField.init(() => ({
        points: initial.points ? clonePoints(initial.points) : [],
        visible: initial.visible ?? true,
        flashingId: initial.flashingId ?? null,
      }))
    : readingPointField;
  const changes = onChange
    ? EditorView.updateListener.of(({ startState, state, transactions = [] }) => {
        if (transactions.some(tr => tr.isUserEvent('select.attachmentMode'))) return;
        const points = listReadingPoints(state);
        if (points !== listReadingPoints(startState)) onChange(points);
      })
    : [];
  return [field, readingPointHistory, changes, EditorView.decorations.compute([readingPointField], buildReadingPointDecorations)];
}

/** 仅由显式主动命令创建具名阅读点（普通打字、选字、制卡绝不自动触发）。 */
export function addReadingPoint(
  target: ReadingPointTarget,
  options: AddReadingPointOptions = {},
): ReadingPointMark | null {
  const { state } = target;
  const layer = state.field(readingPointField, false);
  if (!layer) return null;
  const main = state.selection.main;
  const docLen = state.doc.length;
  let from: number;
  let to: number;
  if (options.from !== undefined && options.to !== undefined) {
    from = Math.max(0, Math.min(docLen, Math.floor(options.from)));
    to = Math.max(from, Math.min(docLen, Math.floor(options.to)));
  } else if (!main.empty) {
    from = main.from;
    to = main.to;
  } else {
    const line = state.doc.lineAt(main.head);
    from = line.from;
    to = line.to;
  }
  if (to <= from) return null;
  const paragraphText = state.doc.lineAt(from).text;
  const name = options.name?.trim() || defaultReadingPointName(paragraphText);
  const id = options.id?.trim() || `rp-${crypto.randomUUID()}`;
  const mark: ReadingPointMark = { id, name, ranges: [{ start: from, end: to }] };
  target.dispatch(
    state.update({
      effects: addReadingPointEffect.of(mark),
      annotations: isolateHistory.of('full'),
    }),
  );
  return mark;
}

export function renameReadingPoint(target: ReadingPointTarget, id: string, name: string): boolean {
  const { state } = target;
  const layer = state.field(readingPointField, false);
  const trimmed = name.trim();
  if (!layer || !trimmed || !layer.points.some(point => point.id === id)) return false;
  target.dispatch(
    state.update({
      effects: renameReadingPointEffect.of({ id, name: trimmed }),
      annotations: isolateHistory.of('full'),
    }),
  );
  return true;
}

export function removeReadingPoint(target: ReadingPointTarget, id: string): boolean {
  const { state } = target;
  const layer = state.field(readingPointField, false);
  if (!layer || !layer.points.some(point => point.id === id)) return false;
  target.dispatch(
    state.update({
      effects: removeReadingPointEffect.of(id),
      annotations: isolateHistory.of('full'),
    }),
  );
  return true;
}

export function setReadingPointVisibility(target: ReadingPointTarget, visible: boolean): boolean {
  const { state } = target;
  if (!state.field(readingPointField, false)) return false;
  target.dispatch(state.update({ effects: setReadingPointVisibilityEffect.of(visible) }));
  return true;
}

/** 定位到指定阅读点并置临时突出显示状态（隐藏态下不改写用户显隐开关）。 */
export function locateReadingPoint(target: ReadingPointTarget, id: string): ReadingPointMark | null {
  const { state } = target;
  const layer = state.field(readingPointField, false);
  const point = layer?.points.find(item => item.id === id);
  if (!point || !point.ranges.length) return null;
  const first = point.ranges[0];
  const last = point.ranges[point.ranges.length - 1];
  target.dispatch(
    state.update({
      selection: { anchor: first.start, head: last.end },
      effects: flashReadingPointEffect.of(point.id),
    }),
  );
  return point;
}

export function clearReadingPointFlash(target: ReadingPointTarget): boolean {
  const { state } = target;
  if (!state.field(readingPointField, false)) return false;
  target.dispatch(state.update({ effects: flashReadingPointEffect.of(null) }));
  return true;
}

/** 读取完整阅读点列表（即便正文高亮开关关闭，底层锚点仍完整可读）。 */
export function listReadingPoints(state: EditorState): readonly ReadingPointMark[] {
  return state.field(readingPointField, false)?.points ?? [];
}

/** 计算当前正文应渲染的阅读点集合（隐藏态仅放行临时突出显示的条目）。 */
export function visibleReadingPoints(state: EditorState): readonly ReadingPointMark[] {
  const layer = state.field(readingPointField, false);
  if (!layer) return [];
  if (layer.visible) return layer.points;
  if (!layer.flashingId) return [];
  return layer.points.filter(point => point.id === layer.flashingId);
}

export function isReadingPointVisible(state: EditorState): boolean {
  return state.field(readingPointField, false)?.visible ?? true;
}

export function flashingReadingPointId(state: EditorState): string | null {
  return state.field(readingPointField, false)?.flashingId ?? null;
}
