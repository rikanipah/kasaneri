/** 正文与阅读点共用保存队列，只有写入成功才能推进点位基线。 */
import { t } from '../../core/i18n';
import type { SaveInput } from '../../core/model';
import {
  type StoredReadingPoint,
  type ReadingEditor,
  normalizeStoredReadingPoints,
  readingPointsSettingKey,
  serializeReadingPoints,
} from '../editor';
import { type Draft, isDirty } from '../primitives';

type PointChange = {
  before: unknown;
  value: ReturnType<typeof serializeReadingPoints>;
  revision: number;
  preserve?: boolean;
};

export interface PointSaveRequest {
  (
    action: 'save',
    payload: SaveInput & { readingPointChange: PointChange },
  ): Promise<{ revision: number; pointNames?: string[] }>;
  (action: 'settingSet', payload: PointChange & { key: ReturnType<typeof readingPointsSettingKey> }): Promise<unknown>;
}

export class ReadingPointSaves {
  readonly pending = new WeakMap<Draft, StoredReadingPoint[]>();
  readonly baseline = new WeakMap<Draft, unknown>();

  /** 判定草稿是否存在尚未落盘的正文或阅读点变更（统一「需要写入」口径）。 */
  hasPendingWrite(draft: Draft): boolean {
    return isDirty(draft) || this.pending.has(draft);
  }

  /** 同修订号重挂草稿时保留尚未提交的阅读点，避免对象浅拷贝导致 WeakMap 丢失。 */
  transferPending(from: Draft | undefined, to: Draft): StoredReadingPoint[] | undefined {
    if (!from || from === to) return this.pending.get(to);
    const points = this.pending.get(from);
    if (points) {
      this.pending.set(to, points);
      this.pending.delete(from);
    }
    return points;
  }

  /** 以已确认的服务端基线覆盖点位状态（如撤销完成后）。 */
  acceptBaseline(draft: Draft, raw: unknown): void {
    this.pending.delete(draft);
    this.baseline.set(draft, raw);
  }

  async persist(
    draft: Draft,
    editors: () => { question: ReadingEditor; answer?: ReadingEditor } | null,
    request: PointSaveRequest,
    flush: () => void,
    onSaved: () => void,
  ): Promise<void> {
    let saved = false;
    while (this.hasPendingWrite(draft)) {
      const { content, answer, documents } = draft;
      const points = this.pending.get(draft);
      const before = this.baseline.get(draft) ?? null;
      const current = points ? [...points] : [];
      if (points && !editors()?.answer) {
        current.push(...normalizeStoredReadingPoints(before).filter(p => p.section === 'answer'));
      }
      const value = serializeReadingPoints(current);
      if (
        value.length !== current.length ||
        value.some((item, i) => item.name !== current[i].name || item.ranges.length !== current[i].ranges.length) ||
        JSON.stringify(value).length > 65536
      )
        throw Error(t('阅读点超过保存限制，未覆盖上次保存的记录。请缩短名称或减少阅读点后再试。'));
      const change = { before, value, revision: draft.note.revision, ...(!points ? { preserve: true } : {}) };
      const commitPoints = (reply: unknown) => {
        if (!points) return;
        const names = reply && typeof reply === 'object' && 'pointNames' in reply ? reply.pointNames : null;
        const changed = new Map<string, { id: string; before: string; name: string }>();
        if (Array.isArray(names) && names.length === value.length) {
          for (const [index, point] of value.entries()) {
            const name = names[index];
            if (typeof name === 'string' && name !== point.name)
              changed.set(point.id, { id: point.id, before: point.name, name });
          }
        }
        const apply = (point: StoredReadingPoint) => {
          const change = changed.get(point.id);
          return change && point.name === change.before ? { ...point, name: change.name } : point;
        };
        const stored = changed.size ? value.map(apply) : value;
        this.baseline.set(
          draft,
          before && typeof before === 'object' && !Array.isArray(before) ? { ...before, points: stored } : stored,
        );
        const pending = this.pending.get(draft);
        if (pending === points) this.pending.delete(draft);
        else if (pending && changed.size) this.pending.set(draft, pending.map(apply));
        if (changed.size) {
          const updates = [...changed.values()];
          const currentEditors = editors();
          currentEditors?.question.acceptReadingPointNames?.(updates);
          currentEditors?.answer?.acceptReadingPointNames?.(updates);
        }
      };
      if (!isDirty(draft)) {
        const reply = await request('settingSet', { key: readingPointsSettingKey(draft.note.id), ...change });
        commitPoints(reply);
        flush();
        continue;
      }

      const anchors = [
        ...(editors()?.question.anchorRangesForSave() ?? []),
        ...(editors()?.answer?.anchorRangesForSave() ?? []),
      ];
      const result = await request('save', {
        id: draft.note.id,
        revision: draft.note.revision,
        content: documents.content.text,
        answer: documents.answer.text,
        documents,
        readingPointChange: change,
        ...(anchors.length ? { anchors } : {}),
      });
      commitPoints(result);
      draft.note.revision = result.revision;
      draft.note.content = content;
      draft.note.answer = answer;
      draft.note.documents = documents;
      draft.savedContent = content;
      draft.savedAnswer = answer;
      saved = true;
      // 等待实际写盘时用户仍可能继续输入，连同新一轮已提交给编辑器的内容一起保存。
      flush();
    }

    if (saved) onSaved();
  }
}
