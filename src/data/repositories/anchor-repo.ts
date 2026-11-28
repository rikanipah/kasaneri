import { t } from '../../core/i18n';
import { documentStamp, locateAnchor, makeAnchor, remapAnchor } from '../../content/anchors';
import { projectDocument, projectedOffset, validAttachmentDocument, type AttachmentDocument } from '../../core/attachment-document';
import type { Anchor, DirectedHighlightInput, HighlightPasteInput, HighlightPasteResult, HighlightPasteUndo, Material, SaveInput } from '../../core/model';
import type { SqlCore } from '../connection';

export type AnchorHost = {
  sql: SqlCore;
  getNode(id: string): Material | null;
  save(input: SaveInput): { revision: number };
  move(id: string, parentId: string | null, restore?: { expectedParentId: string | null }, peerId?: string, allowCardParent?: boolean): void;
};

export class AnchorRepository {
  constructor(private readonly host: AnchorHost) {}

  setAnchor(input: { id: string; from: number; to: number; sourceId?: string; sourceRevision?: number; section?: 'question' | 'answer' }): { quote: string; start: number } {
    const child = this.host.getNode(input.id);
    if (!child || child.kind === 'folder') throw Error(t('卡片不存在。'));
    const anchor = child.anchor as Anchor | null;
    const sourceId = child.sourceId ?? input.sourceId ?? child.parentId;
    const parent = sourceId ? this.host.getNode(sourceId) : null;
    if (!parent) throw Error(t('来源卡片已删除。'));
    if (input.sourceId !== undefined && (parent.id !== input.sourceId || parent.revision !== input.sourceRevision))
      throw Error(t('来源正文已改变，请重新选择。'));
    const section = (input.section ?? anchor?.section) === 'answer' ? 'answer' : 'question';
    const text = section === 'answer' ? parent.answer : parent.content;
    const from = Math.max(0, Math.min(Math.floor(Number(input.from) || 0), Math.max(0, text.length - 1)));
    const rawTo = Math.floor(Number(input.to) || 0);
    if (rawTo <= from) throw Error(t('锚点区间为空。'));
    const to = Math.min(text.length, rawTo);
    if (to <= from) throw Error(t('锚点区间为空。'));
    const next: Anchor = {
      ...anchor, quote: text.slice(from, to),
      prefix: text.slice(Math.max(0, from - 40), from), suffix: text.slice(to, to + 40), start: from,
      ranges: [{ start: from, end: to }],
      highlight: anchor?.highlight ?? (child.kind === 'cloze' ? 'cloze' : child.kind === 'topic' ? 'topic' : 'extract'),
      ...(section === 'answer' ? { section } : {}),
    };
    this.host.sql.query('UPDATE nodes SET anchor=?,source_id=COALESCE(source_id,?),updated_at=? WHERE id=?')
      .run(JSON.stringify(next), parent.id, new Date().toISOString(), child.id);
    return { quote: next.quote, start: from };
  }

  pasteHighlight(input: HighlightPasteInput): HighlightPasteResult {
    return this.host.sql.transaction(() => {
      const child = this.host.getNode(input.childId), source = this.host.getNode(input.sourceId), target = this.host.getNode(input.targetId);
      const previousAnchor = child?.anchor;
      const sourceKey = input.sourceSection === 'answer' ? 'answer' : 'content', key = input.section === 'answer' ? 'answer' : 'content';
      const before = target?.documents?.[key];
      if (!child || !previousAnchor || !source || child.sourceId !== source.id || source.id === target?.id ||
        (previousAnchor.section ?? 'question') !== input.sourceSection || locateAnchor(source[sourceKey], previousAnchor) < 0 ||
        !validAttachmentDocument(input.document) || projectDocument(input.document).trim() !== previousAnchor.quote.trim())
        throw Error(t('原高亮已变化，请重新复制。'));
      if (!target?.documents || !before || target.kind === 'folder' || target.revision !== input.targetRevision ||
        JSON.stringify(before) !== JSON.stringify(input.expectedDocument) ||
        !Number.isInteger(input.from) || !Number.isInteger(input.to) || input.from < 0 || input.to < input.from || input.to > before.text.length)
        throw Error(t('目标正文已变化，请重新粘贴。'));
      const { from, to, document } = input, delta = document.text.length - (to - from);
      const after = {
        text: before.text.slice(0, from) + document.text + before.text.slice(to),
        objects: [...before.objects.filter(object => object.at < from), ...document.objects.map(object => ({ ...object, at: object.at + from })),
          ...before.objects.filter(object => object.at >= to).map(object => ({ ...object, at: object.at + delta }))],
      };
      const start = projectedOffset(before.objects, from), end = start + projectDocument(document).length;
      const anchor = { ...makeAnchor(projectDocument(after), start, end, input.section), highlight: previousAnchor.highlight };
      const affected = this.highlightAnchors(target.id, input.section);
      const revision = this.saveEditedDocument(target, key, after);
      const adjusted = this.highlightAnchors(target.id, input.section);
      const changes = [...affected].flatMap(([id, before]) => {
        const after = adjusted.get(id) ?? null;
        return before === after ? [] : [{ id, before, after }];
      });
      this.host.move(child.id, target.id, undefined, undefined, true);
      this.writeHighlightSource(child.id, target.id, anchor);
      return {
        revision, document: after, undo: {
          childId: child.id, sourceId: source.id, previousParentId: child.parentId,
          previousAnchor, targetId: target.id, section: input.section, before, after, anchor, changes,
        },
      };
    });
  }

  undoHighlightPaste(undo: HighlightPasteUndo): { revision: number; document: AttachmentDocument } {
    return this.host.sql.transaction(() => {
      const target = this.host.getNode(undo.targetId), child = this.host.getNode(undo.childId), source = this.host.getNode(undo.sourceId);
      const key = undo.section === 'answer' ? 'answer' : 'content';
      if (!target?.documents || !child || !source || child.parentId !== target.id || child.sourceId !== target.id ||
        JSON.stringify(child.anchor) !== JSON.stringify(undo.anchor) ||
        JSON.stringify(target.documents[key]) !== JSON.stringify(undo.after))
        throw Error(t('高亮或目标正文已变化，无法撤销这次移动。'));
      const oldText = undo.previousAnchor.section === 'answer' ? source.answer : source.content;
      const at = locateAnchor(oldText, undo.previousAnchor);
      const current = this.highlightAnchors(target.id, undo.section);
      const originalAnchors = undo.changes.map(change => ({ change, node: this.host.getNode(change.id) }));
      if (at < 0 || originalAnchors.some(({ change, node }) => !node || (node.sourceId ?? node.parentId) !== target.id ||
        (current.get(change.id) ?? null) !== change.after || (change.after === null && node.anchor !== null)))
        throw Error(t('高亮或目标正文已变化，无法撤销这次移动。'));
      this.host.move(child.id, undo.previousParentId, { expectedParentId: target.id });
      this.writeHighlightSource(child.id, source.id, {
        ...undo.previousAnchor,
        ...makeAnchor(oldText, at, at + undo.previousAnchor.quote.length, undo.previousAnchor.section),
      });
      const revision = this.saveEditedDocument(target, key, undo.before);
      for (const { change } of originalAnchors)
        this.host.sql.query('UPDATE nodes SET anchor=? WHERE id=?').run(change.before, change.id);
      return { revision, document: undo.before };
    });
  }

  setDirectedHighlight(input: DirectedHighlightInput): { quote: string; start: number } {
    return this.host.sql.transaction(() => {
      const source = this.host.getNode(input.sourceId), target = this.host.getNode(input.targetId);
      if (!source || source.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
      if (source.id === target.id) throw Error(t('请选择另一张卡片。'));
      if (source.revision !== input.revision) throw Error(t('来源正文已改变，请重新选择。'));
      const section = input.section === 'answer' ? 'answer' : 'question';
      const text = section === 'answer' ? source.answer : source.content;
      const from = Math.max(0, Math.min(Math.floor(Number(input.from) || 0), text.length));
      const rawTo = Math.floor(Number(input.to) || 0);
      if (rawTo <= from) throw Error(t('锚点区间为空。'));
      const to = Math.min(text.length, rawTo);
      if (to <= from) throw Error(t('锚点区间为空。'));
      if (!text.slice(from, to).trim()) throw Error(t('选区为空。'));
      const anchor: Anchor = { ...makeAnchor(text, from, to, section === 'answer' ? 'answer' : undefined), highlight: 'related' };
      const [parentId, childId] = [source.id, target.id].sort();
      this.host.sql.query(`INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor) VALUES(?,?,'related',?,?)
        ON CONFLICT(parent_id,child_id,kind) DO UPDATE SET source_id=excluded.source_id,anchor=excluded.anchor`)
        .run(parentId, childId, source.id, JSON.stringify(anchor));
      return { quote: anchor.quote, start: from };
    });
  }

  removeHighlight(input: { id: string; sourceId?: string }): boolean {
    const card = this.host.getNode(input.id);
    if (!card || card.kind === 'folder') throw Error(t('卡片不存在。'));
    if (input.sourceId) {
      const source = this.host.getNode(input.sourceId);
      if (!source || source.kind === 'folder') throw Error(t('来源卡片已删除。'));
      const [parentId, childId] = [source.id, card.id].sort();
      return Number(this.host.sql.query("UPDATE card_relations SET anchor=NULL WHERE kind='related' AND parent_id=? AND child_id=? AND anchor IS NOT NULL")
        .run(parentId, childId).changes) > 0;
    }
    return Number(this.host.sql.query('UPDATE nodes SET anchor=NULL WHERE id=? AND anchor IS NOT NULL').run(card.id).changes) > 0;
  }

  anchors(id: string): { id: string; anchor: Anchor }[] {
    const children = this.host.sql.query("SELECT id,anchor,kind FROM nodes WHERE source_id=? AND kind IN ('material','cloze','topic') AND anchor IS NOT NULL AND deleted_at IS NULL")
      .all(id).map(row => {
        const anchor = JSON.parse(String(row.anchor));
        return { id: String(row.id), anchor: { ...anchor, nodeId: String(row.id), highlight: anchor.highlight || (row.kind === 'cloze' ? 'cloze' : 'extract') } };
      });
    return [...children, ...this.directedHighlights(id)];
  }

  private directedHighlights(sourceId: string): { id: string; anchor: Anchor }[] {
    const target = 'CASE WHEN r.source_id=r.parent_id THEN r.child_id ELSE r.parent_id END';
    return this.host.sql.query(`
      SELECT ${target} AS targetId,r.anchor
      FROM card_relations r JOIN nodes n ON n.id=${target}
      WHERE r.kind='related' AND r.source_id=? AND r.anchor IS NOT NULL AND n.deleted_at IS NULL
    `).all(sourceId).map(row => {
      const anchor = JSON.parse(String(row.anchor));
      return { id: String(row.targetId), anchor: { ...anchor, nodeId: String(row.targetId), highlight: 'related' } };
    });
  }

  applyAnchorRanges(previousContent: string, content: string, answer: string,
    ranges: Array<{ id: string; section?: 'question' | 'answer'; ranges: Array<{ start: number; end: number }> }>): Set<string> {
    const done = new Set<string>();
    for (const entry of ranges) {
      const row = this.host.sql.query('SELECT id,anchor FROM nodes WHERE id=? AND anchor IS NOT NULL AND deleted_at IS NULL').get(entry.id) as { id: string; anchor: string } | undefined;
      if (!row) continue;
      let anchor: Anchor;
      try { anchor = JSON.parse(String(row.anchor)) as Anchor; } catch { continue; }
      if (anchor.stamp && previousContent && anchor.stamp !== documentStamp(previousContent)) continue;
      const section = anchor.section === 'answer' ? 'answer' : 'question';
      if (entry.section && entry.section !== section) continue;
      const text = section === 'answer' ? answer : content;
      const next = entry.ranges
        .map(range => ({ start: Math.max(0, Math.floor(range.start)), end: Math.min(text.length, Math.floor(range.end)) }))
        .filter(range => range.end > range.start)
        .sort((left, right) => left.start - right.start);
      if (!next.length) {
        this.host.sql.query('UPDATE nodes SET anchor=NULL WHERE id=?').run(row.id);
        done.add(row.id);
        continue;
      }
      const first = next[0], last = next[next.length - 1];
      const rebuilt: Anchor = {
        ...anchor, ranges: next, stamp: documentStamp(text),
        quote: next.map(range => text.slice(range.start, range.end)).join(''),
        prefix: text.slice(Math.max(0, first.start - 40), first.start),
        suffix: text.slice(last.end, last.end + 40),
        start: first.start,
      };
      this.host.sql.query('UPDATE nodes SET anchor=? WHERE id=?').run(JSON.stringify(rebuilt), row.id);
      done.add(row.id);
    }
    return done;
  }

  remapChildAnchors(parentId: string, oldContent: string, newContent: string, oldAnswer: string, newAnswer: string, skip?: ReadonlySet<string>): void {
    if (oldContent === newContent && oldAnswer === newAnswer) return;
    const rows = this.host.sql.query('SELECT id,anchor FROM nodes WHERE (source_id=? OR (source_id IS NULL AND parent_id=?)) AND anchor IS NOT NULL AND deleted_at IS NULL').all(parentId, parentId) as Array<{ id: string; anchor: string }>;
    for (const row of rows) {
      if (skip?.has(row.id)) continue;
      let anchor: Anchor;
      try { anchor = JSON.parse(String(row.anchor)) as Anchor; } catch { continue; }
      const section = anchor.section === 'answer' ? 'answer' : 'question';
      const oldText = section === 'answer' ? oldAnswer : oldContent, newText = section === 'answer' ? newAnswer : newContent;
      if (oldText === newText) continue;
      const next = remapAnchor(oldText, newText, anchor);
      if (next) this.host.sql.query('UPDATE nodes SET anchor=? WHERE id=?').run(JSON.stringify(next), row.id);
      else this.host.sql.query('UPDATE nodes SET anchor=NULL WHERE id=?').run(row.id);
    }
    const directed = this.host.sql.query(`SELECT parent_id AS parentId,child_id AS childId,anchor FROM card_relations
      WHERE kind='related' AND source_id=? AND anchor IS NOT NULL`).all(parentId) as Array<{ parentId: string; childId: string; anchor: string }>;
    for (const row of directed) {
      let anchor: Anchor;
      try { anchor = JSON.parse(String(row.anchor)) as Anchor; } catch { continue; }
      const section = anchor.section === 'answer' ? 'answer' : 'question';
      const oldText = section === 'answer' ? oldAnswer : oldContent, newText = section === 'answer' ? newAnswer : newContent;
      if (oldText === newText) continue;
      const next = remapAnchor(oldText, newText, anchor);
      this.host.sql.query("UPDATE card_relations SET anchor=? WHERE parent_id=? AND child_id=? AND kind='related'")
        .run(next ? JSON.stringify(next) : null, row.parentId, row.childId);
    }
  }

  private highlightAnchors(id: string, section: 'question' | 'answer'): Map<string, string> {
    const rows = this.host.sql.query(`SELECT id,anchor FROM nodes
      WHERE (source_id=? OR (source_id IS NULL AND parent_id=?)) AND anchor IS NOT NULL AND deleted_at IS NULL
        AND COALESCE(json_extract(anchor,'$.section'),'question')=?`).all(id, id, section);
    return new Map(rows.map(row => [String(row.id), String(row.anchor)]));
  }

  private saveEditedDocument(node: Material, key: 'content' | 'answer', document: AttachmentDocument): number {
    const documents = { ...node.documents!, [key]: document };
    return this.host.save({
      id: node.id, revision: node.revision,
      content: documents.content.text, answer: documents.answer.text, documents,
    }).revision;
  }

  private writeHighlightSource(id: string, sourceId: string, anchor: Anchor): void {
    this.host.sql.query('UPDATE nodes SET source_id=?,anchor=?,updated_at=? WHERE id=?')
      .run(sourceId, JSON.stringify(anchor), new Date().toISOString(), id);
  }
}
