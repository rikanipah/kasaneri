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
  (action: 'save', payload: SaveInput & { readingPointChange: PointChange }): Promise<{ revision: number }>;
  (action: 'settingSet', payload: PointChange & { key: ReturnType<typeof readingPointsSettingKey> }): Promise<unknown>;
}

export class ReadingPointSaves {
  readonly pending = new WeakMap<Draft, StoredReadingPoint[]>();
  readonly baseline = new WeakMap<Draft, unknown>();
  async persist(
    draft: Draft,
    editors: () => { question: ReadingEditor; answer?: ReadingEditor } | null,
    request: PointSaveRequest,
    flush: () => void,
    onSaved: () => void,
  ): Promise<void> {
    let saved = false;
    while (isDirty(draft) || this.pending.has(draft)) {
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
      const commitPoints = () => {
        if (points)
          this.baseline.set(
            draft,
            before && typeof before === 'object' && !Array.isArray(before) ? { ...before, points: value } : value,
          );
        if (this.pending.get(draft) === points) this.pending.delete(draft);
      };
      if (!isDirty(draft)) {
        await request('settingSet', { key: readingPointsSettingKey(draft.note.id), ...change });
        commitPoints();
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
      if (points || before !== null) commitPoints();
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
