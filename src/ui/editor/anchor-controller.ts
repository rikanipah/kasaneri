/** 正文锚点区间缓存、编辑位移追踪与高亮刷新管理。 */
import type { Transaction } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import type { EditorState } from '@codemirror/state';
import { anchorSpans, documentStamp, transformRanges, type DocumentChange } from '../../content/anchors';
import {
  documentOffset,
  projectDocument,
  projectedOffset,
  type AttachmentDocument,
} from '../../core/attachment-document';
import type { Anchor, AnchorRangeUpdate, HighlightVisibility } from '../../core/model';
import { type TextAnchorEdit } from '../primitives';
import { attachmentField } from './attachments';
import { redraw } from './core-setup';
import type { AttachmentTarget } from './widgets';

/** 锚点编辑器的区间缓存与位移追踪（弱事务映射缓存 edits）。 */
export class AnchorController {
  private view: EditorView | null;
  private readonly liveRanges = new Map<string, { start: number; end: number }[]>();
  private readonly liveDirected = new Map<string, { start: number; end: number }[]>();
  private readonly livePrerequisite = new Map<string, { start: number; end: number }[]>();
  private anchorEdits = new WeakMap<Transaction, TextAnchorEdit[]>();
  private cachedPlaced: {
    placed: import('./decorations').PlacedAnchor[];
    doc: EditorState['doc'];
    objects: unknown;
  } | null = null;

  constructor(
    private readonly options: {
      section: 'question' | 'answer';
      anchors: Anchor[];
      highlights?: Partial<HighlightVisibility>;
      mode?: 'live' | 'source' | 'reading';
      onNavigate: (id: string) => void;
      onImageContext?: (event: MouseEvent, attachment: AttachmentTarget) => void;
    },
    view: EditorView | null,
  ) {
    this.view = view;
  }

  /** 视图创建后绑定（构造期 view 尚未存在）。 */
  bindView(view: EditorView): void {
    this.view = view;
  }

  /** 暴露给装饰层的锚点区间映射（只读）。 */
  anchorMap(anchor: Anchor): Map<string, Array<{ start: number; end: number }>> {
    if (anchor.highlight === 'prerequisite') return this.livePrerequisite;
    return anchor.highlight === 'related' ? this.liveDirected : this.liveRanges;
  }

  private liveAnchorMaps() {
    return [
      [false, this.liveRanges],
      [true, this.liveDirected],
      ['prerequisite', this.livePrerequisite],
    ] as const;
  }

  /** 重设锚点：循环外单次 documentStamp(source) $O(1) 直通清缓存。 */
  setAnchors(anchors: Anchor[]): void {
    this.options.anchors = anchors;
    this.cachedPlaced = null;
    for (const [, live] of this.liveAnchorMaps()) live.clear();

    const source = projectDocument({
      text: this.view!.state.doc.toString(),
      objects: this.view!.state.field(attachmentField),
    });
    const currentStamp = documentStamp(source);
    for (const anchor of anchors) {
      if (!anchor.nodeId || (anchor.section ?? 'question') !== this.options.section) continue;
      const ranges = anchorSpans(source, anchor, currentStamp);
      if (!ranges.length) continue;
      this.anchorMap(anchor).set(anchor.nodeId, ranges);
    }
    this.view!.dispatch({ effects: redraw.of() });
  }

  anchorRangesForSave(): AnchorRangeUpdate[] {
    const result: AnchorRangeUpdate[] = [];
    for (const [directed, live] of this.liveAnchorMaps()) {
      for (const [id, ranges] of live) result.push({ id, section: this.options.section, directed, ranges });
    }
    return result;
  }

  /** 编辑事务位移追踪：区间随 ChangeSet 映射，变化写入弱映射缓存。 */
  trackAnchorChanges(transaction: Transaction): void {
    if (!this.liveAnchorMaps().some(([, live]) => live.size)) return;
    const before = transaction.startState.field(attachmentField),
      after = transaction.state.field(attachmentField);
    const changes: DocumentChange[] = [];
    let minFromA = Infinity;
    transaction.changes.iterChanges((fromA, toA, fromB, toB) => {
      const pFromA = projectedOffset(before, fromA);
      if (pFromA < minFromA) minFromA = pFromA;
      changes.push({
        fromA: pFromA,
        toA: projectedOffset(before, toA),
        fromB: projectedOffset(after, fromB),
        toB: projectedOffset(after, toB),
      });
    });
    if (!changes.length) return;
    const edits: TextAnchorEdit[] = [];
    for (const [directed, live] of this.liveAnchorMaps()) {
      for (const [id, ranges] of live) {
        if (!ranges.length || ranges[ranges.length - 1].end <= minFromA) continue;
        const next = transformRanges(ranges, changes);
        if (
          next.length === ranges.length &&
          next.every(({ start, end }, i) => start === ranges[i].start && end === ranges[i].end)
        )
          continue;
        live.set(id, next);
        edits.push({ id, directed, ranges, expected: next });
      }
    }
    if (edits.length) {
      this.cachedPlaced = null;
      this.anchorEdits.set(transaction, edits);
    }
  }

  /** 取事务缓存的锚点编辑（无则空数组）。 */
  editsFor(transaction: Transaction): TextAnchorEdit[] {
    return this.anchorEdits.get(transaction) ?? [];
  }

  /** 锚点装饰输入的 placed 缓存：文档或附件对象变化时重算。 */
  placedCache(state: EditorState, objects: unknown): import('./decorations').PlacedAnchor[] | null {
    if (!this.cachedPlaced || this.cachedPlaced.doc !== state.doc || this.cachedPlaced.objects !== objects) {
      this.invalidatePlaced();
      return null;
    }
    return this.cachedPlaced.placed;
  }

  storePlaced(state: EditorState, objects: unknown, placed: import('./decorations').PlacedAnchor[]): void {
    this.cachedPlaced = { placed, doc: state.doc, objects };
  }

  invalidatePlaced(): void {
    this.cachedPlaced = null;
  }

  /** 锚点命中区域类型表（供导航选择器）。 */
  highlightTypes(ids: string[]): Record<string, string> {
    const types: Record<string, string> = {};
    for (const anchor of this.options.anchors) {
      if (!anchor.nodeId || types[anchor.nodeId] || !ids.includes(anchor.nodeId)) continue;
      const type = anchor.highlight ?? 'extract';
      if ((anchor.section ?? 'question') !== this.options.section || this.options.highlights?.[type] === false)
        continue;
      types[anchor.nodeId] = type;
    }
    return types;
  }

  /** 跳转到锚点源码区间并居中。 */
  selectSource(anchor: Anchor): boolean {
    const { state } = this.view!;
    const source = projectDocument({ text: state.doc.toString(), objects: state.field(attachmentField) });
    const spans = anchorSpans(source, anchor);
    if (!spans.length) return false;

    const at = this.editorPosition(spans[0].start);
    const head = this.editorPosition(spans[spans.length - 1].end);
    this.view!.dispatch({ selection: { anchor: at, head }, effects: EditorView.scrollIntoView(at, { y: 'center' }) });
    this.view!.focus();
    return true;
  }

  /** 附件文档坐标投影：编辑器位置 ↔ 源码位置互转。 */
  sourcePosition(at: number): number {
    return projectedOffset(this.view!.state.field(attachmentField), at);
  }

  editorPosition(at: number): number {
    return documentOffset(this.view!.state.field(attachmentField), at);
  }

  attachmentDocument(): AttachmentDocument {
    const state = this.view!.state;
    return { text: state.doc.toString(), objects: state.field(attachmentField) };
  }

  /** 刷新高亮可见性并失效 placed 缓存。 */
  setHighlights(value: Partial<HighlightVisibility>): void {
    this.options.highlights = value;
    this.cachedPlaced = null;
    this.view!.dispatch({ effects: redraw.of() });
  }
}
