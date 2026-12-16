/**
 * 卡片草稿运行时快照与脏状态/只读判定逻辑（不依赖 DOM 与 IPC）。
 */
import type { CardDocuments } from '../../core/attachment-document';
import type { Material } from '../../core/model';

export interface Draft {
  note: Material;
  content: string;
  answer: string;
  savedContent: string;
  savedAnswer: string;
  documents: CardDocuments;
  questionState?: unknown;
  answerState?: unknown;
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
