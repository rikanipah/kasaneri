/** 定义正文高亮锚点、区间更新、定向高亮与高亮粘贴的数据契约。 */
import type { AttachmentDocument } from '../attachment-document';

export type HighlightKey = 'extract' | 'cloze' | 'topic' | 'related' | 'prerequisite' | 'readingPoint';
export type HighlightVisibility = Record<HighlightKey, boolean>;

export interface Anchor {
  quote: string;
  stamp?: string;
  ranges?: Array<{ start: number; end: number }>;
  prefix: string;
  suffix: string;
  start?: number;
  section?: 'question' | 'answer';
  highlight?: HighlightKey;
  nodeId?: string;
}

export interface ConvertHighlightInput {
  sourceId: string;
  targetId: string;
  section: 'question' | 'answer';
  revision: number;
  relation: 'parent' | 'sibling' | 'child';
  directed: boolean;
}

export type AnchorRangeUpdate = {
  id: string;
  section?: Anchor['section'];
  directed?: boolean | 'prerequisite';
  ranges: NonNullable<Anchor['ranges']>;
  expected?: NonNullable<Anchor['ranges']>;
};

export interface DirectedHighlightInput {
  sourceId: string;
  targetId: string;
  from: number;
  to: number;
  section: 'question' | 'answer';
  revision: number;
  relation?: 'parent' | 'child' | 'sibling';
  prerequisite?: 'parent' | 'child' | true;
}

export interface HighlightPasteInput {
  childId: string;
  sourceId: string;
  sourceSection: 'question' | 'answer';
  targetId: string;
  targetRevision: number;
  section: 'question' | 'answer';
  from: number;
  to: number;
  document: AttachmentDocument;
  expectedDocument: AttachmentDocument;
}

export interface HighlightAnchorChange {
  id: string;
  before: string;
  after: string | null;
}

export type HighlightPasteUndo = {
  childId: string;
  sourceId: string;
  previousParentId: string | null;
  previousAnchor: Anchor;
  targetId: string;
  section: 'question' | 'answer';
  before: AttachmentDocument;
  after: AttachmentDocument;
  anchor: Anchor;
  changes: HighlightAnchorChange[];
  directedChanges: HighlightAnchorChange[];
};

export interface HighlightPasteResult {
  revision: number;
  document: AttachmentDocument;
  undo: HighlightPasteUndo;
}
