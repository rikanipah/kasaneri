/**
 * 卡片草稿的纯逻辑（从 ui/app.ts 抽出）。
 *
 * `Draft` 是「编辑器里这份内容」的运行时快照：正文/答案、上次保存的值、文档对象、两个编辑器状态。
 * 这里只放**不依赖 DOM 与 IPC** 的部分：脏判定、只读/遮罩判定。
 */
import type { CardDocuments } from '../core/attachment-document';
import type { Material } from '../core/model';

export interface Draft {
  note: Material;
  content: string;
  answer: string;
  savedContent: string;
  savedAnswer: string;
  documents: CardDocuments;
  questionState?: any;
  answerState?: any;
}

export function isDirty(draft: Draft): boolean {
  return draft.content !== draft.savedContent || draft.answer !== draft.savedAnswer;
}

export interface StudyFlags {
  studyMode: 'cards' | 'reading' | null;
  studyItemId: string | null;
  editing: boolean;
  answerShown: boolean;
  hasImageMask: boolean;
}

export interface Presentation {
  readOnly: boolean;
  coverMask: boolean;
  hideAnswer: boolean;
}

export function cardPresentation(draft: Draft, flags: StudyFlags): Presentation {
  const active = flags.studyItemId === draft.note.id && flags.studyMode !== null;
  const reviewing = active && flags.studyMode === 'cards' && draft.note.kind === 'cloze';
  const readOnly = reviewing && !flags.editing;
  const coverMask = reviewing && !flags.answerShown;
  return {
    readOnly,
    coverMask,
    hideAnswer: coverMask || (reviewing && !flags.editing && !draft.answer.trim() && flags.hasImageMask),
  };
}
