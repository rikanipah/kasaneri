/** 读写正文高亮锚点、区间更新及定向高亮转换。 */
import { t } from '../../core/i18n';
import {
  anchorRanges,
  documentStamp,
  highlightOfKind,
  locateAnchor,
  makeAnchor,
  remapAnchor,
} from '../../content/anchors';
import {
  projectDocument,
  projectedOffset,
  validAttachmentDocument,
  type AttachmentDocument,
} from '../../core/attachment-document';
import type {
  Anchor,
  AnchorRangeUpdate,
  DirectedHighlightInput,
  HighlightAnchorChange,
  HighlightPasteInput,
  HighlightPasteResult,
  HighlightPasteUndo,
  Material,
  SaveInput,
} from '../../core/model';
import { recordPrerequisiteRelation, recordRelatedRelation, saveRelatedHighlight } from '../../sync/op-reducers';
import type { SqlCore } from '../connection';

/**
 * 锚点维护：设置 / 重算 / 高亮复制粘贴。从 node-repo 拆出来的一层，
 * 只碰 nodes.anchor 与 source_id，卡片本身的增删改仍由 NodeRepository 负责。
 */
export type AnchorHost = {
  sql: SqlCore;
  getNode(id: string): Material | null;
  save(input: SaveInput): { revision: number };
  move(
    id: string,
    parentId: string | null,
    restore?: { expectedParentId: string | null },
    peerId?: string,
    allowCardParent?: boolean,
  ): void;
};

function changedAnchors(before: Map<string, string>, after: Map<string, string>): HighlightAnchorChange[] {
  return [...before].flatMap(([id, original]) => {
    const current = after.get(id) ?? null;
    return original === current ? [] : [{ id, before: original, after: current }];
  });
}

export class AnchorRepository {
  constructor(private readonly host: AnchorHost) {}

  setAnchor(input: {
    id: string;
    from: number;
    to: number;
    sourceId?: string;
    sourceRevision?: number;
    section?: 'question' | 'answer';
    directoryScope?: 'parent' | 'child' | 'sibling';
  }): { quote: string; start: number } {
    const child = this.host.getNode(input.id);
    if (!child || child.kind === 'folder') throw Error(t('卡片不存在。'));
    const anchor = child.anchor as Anchor | null;

    const sourceId = input.directoryScope ? input.sourceId : (child.sourceId ?? input.sourceId ?? child.parentId);
    const parent = sourceId ? this.host.getNode(sourceId) : null;
    if (!parent) throw Error(t('来源卡片已删除。'));
    if (input.sourceId !== undefined && (parent.id !== input.sourceId || parent.revision !== input.sourceRevision))
      throw Error(t('来源正文已改变，请重新选择。'));
    if (input.directoryScope) {
      const inScope =
        input.directoryScope === 'parent'
          ? parent.parentId === child.id
          : input.directoryScope === 'child'
            ? child.parentId === parent.id
            : child.id !== parent.id && child.parentId === parent.parentId;
      if (!inScope || parent.kind === 'folder') throw Error(t('目标卡片已不在所选直属范围。'));
    }
    const section = (input.section ?? anchor?.section) === 'answer' ? 'answer' : 'question';
    const text = section === 'answer' ? parent.answer : parent.content;
    const from = Math.floor(input.from),
      to = Math.floor(input.to);
    if (from < 0 || to <= from || from >= text.length || to > text.length) throw Error(t('锚点区间为空。'));
    const next: Anchor = {
      ...anchor,
      quote: text.slice(from, to),
      prefix: text.slice(Math.max(0, from - 40), from),
      suffix: text.slice(to, to + 40),
      start: from,
      ranges: [{ start: from, end: to }],
      highlight: input.directoryScope
        ? highlightOfKind(child.kind)
        : (anchor?.highlight ?? (child.kind === 'cloze' ? 'cloze' : child.kind === 'topic' ? 'topic' : 'extract')),
      section: section === 'answer' ? section : undefined,
      stamp: documentStamp(text),
    };
    this.host.sql
      .query('UPDATE nodes SET anchor=?,source_id=?,updated_at=? WHERE id=?')
      .run(JSON.stringify(next), parent.id, new Date().toISOString(), child.id);
    return { quote: next.quote, start: from };
  }

  pasteHighlight(input: HighlightPasteInput): HighlightPasteResult {
    return this.host.sql.transaction(() => {
      const child = this.host.getNode(input.childId),
        source = this.host.getNode(input.sourceId),
        target = this.host.getNode(input.targetId);
      const previousAnchor = child?.anchor;
      const sourceKey = input.sourceSection === 'answer' ? 'answer' : 'content',
        key = input.section === 'answer' ? 'answer' : 'content';
      const before = target?.documents?.[key];
      if (
        !child ||
        !previousAnchor ||
        !source ||
        child.sourceId !== source.id ||
        source.id === target?.id ||
        (previousAnchor.section ?? 'question') !== input.sourceSection ||
        locateAnchor(source[sourceKey], previousAnchor) < 0 ||
        !validAttachmentDocument(input.document) ||
        projectDocument(input.document).trim() !== previousAnchor.quote.trim()
      )
        throw Error(t('原高亮已变化，请重新复制。'));
      if (
        !target?.documents ||
        !before ||
        target.kind === 'folder' ||
        target.revision !== input.targetRevision ||
        JSON.stringify(before) !== JSON.stringify(input.expectedDocument) ||
        !Number.isInteger(input.from) ||
        !Number.isInteger(input.to) ||
        input.from < 0 ||
        input.to < input.from ||
        input.to > before.text.length
      )
        throw Error(t('目标正文已变化，请重新粘贴。'));
      const { from, to, document } = input,
        delta = document.text.length - (to - from);
      const after = {
        text: before.text.slice(0, from) + document.text + before.text.slice(to),
        objects: [
          ...before.objects.filter(object => object.at < from),
          ...document.objects.map(object => ({ ...object, at: object.at + from })),
          ...before.objects.filter(object => object.at >= to).map(object => ({ ...object, at: object.at + delta })),
        ],
      };
      const start = projectedOffset(before.objects, from),
        end = start + projectDocument(document).length;
      const anchor = {
        ...makeAnchor(projectDocument(after), start, end, input.section),
        highlight: previousAnchor.highlight,
      };
      const affected = this.highlightAnchors(target.id, input.section);
      const directed = this.directedAnchors(target.id, input.section);
      const revision = this.saveEditedDocument(target, key, after);
      const changes = changedAnchors(affected, this.highlightAnchors(target.id, input.section));
      const directedChanges = changedAnchors(directed, this.directedAnchors(target.id, input.section));
      for (const change of directedChanges) this.publishDirectedAnchor(target.id, change.id);
      this.host.move(child.id, target.id, undefined, undefined, true);
      this.writeHighlightSource(child.id, target.id, anchor);
      return {
        revision,
        document: after,
        undo: {
          childId: child.id,
          sourceId: source.id,
          previousParentId: child.parentId,
          previousAnchor,
          targetId: target.id,
          section: input.section,
          before,
          after,
          anchor,
          changes,
          directedChanges,
        },
      };
    });
  }

  undoHighlightPaste(undo: HighlightPasteUndo): { revision: number; document: AttachmentDocument } {
    return this.host.sql.transaction(() => {
      const target = this.host.getNode(undo.targetId),
        child = this.host.getNode(undo.childId),
        source = this.host.getNode(undo.sourceId);
      const key = undo.section === 'answer' ? 'answer' : 'content';
      if (
        !target?.documents ||
        !child ||
        !source ||
        child.parentId !== target.id ||
        child.sourceId !== target.id ||
        JSON.stringify(child.anchor) !== JSON.stringify(undo.anchor) ||
        JSON.stringify(target.documents[key]) !== JSON.stringify(undo.after)
      )
        throw Error(t('高亮或目标正文已变化，无法撤销这次移动。'));
      const oldText = undo.previousAnchor.section === 'answer' ? source.answer : source.content;
      const at = locateAnchor(oldText, undo.previousAnchor);
      const current = this.highlightAnchors(target.id, undo.section);
      const originalAnchors = undo.changes.map(change => ({ change, node: this.host.getNode(change.id) }));
      const directedRow = this.host.sql.query(
        "SELECT anchor FROM card_relations WHERE kind='related' AND parent_id=? AND child_id=? AND source_id=?",
      );
      if (
        at < 0 ||
        originalAnchors.some(
          ({ change, node }) =>
            !node ||
            (node.sourceId ?? node.parentId) !== target.id ||
            (current.get(change.id) ?? null) !== change.after ||
            (change.after === null && node.anchor !== null),
        ) ||
        undo.directedChanges.some(
          change =>
            !this.host.getNode(change.id) ||
            directedRow.get(...[target.id, change.id].sort(), target.id)?.anchor !== change.after,
        )
      )
        throw Error(t('高亮或目标正文已变化，无法撤销这次移动。'));
      this.host.move(child.id, undo.previousParentId, { expectedParentId: target.id });
      this.writeHighlightSource(child.id, source.id, {
        ...undo.previousAnchor,
        ...makeAnchor(oldText, at, at + undo.previousAnchor.quote.length, undo.previousAnchor.section),
      });
      const revision = this.saveEditedDocument(target, key, undo.before);
      for (const { change } of originalAnchors)
        this.host.sql.query('UPDATE nodes SET anchor=? WHERE id=?').run(change.before, change.id);
      for (const change of undo.directedChanges) {
        this.host.sql
          .query(
            "UPDATE card_relations SET anchor=? WHERE kind='related' AND parent_id=? AND child_id=? AND source_id=?",
          )
          .run(change.before, ...[target.id, change.id].sort(), target.id);
        this.publishDirectedAnchor(target.id, change.id);
      }
      return { revision, document: undo.before };
    });
  }

  setDirectedHighlight(input: DirectedHighlightInput): { quote: string; start: number } {
    return this.host.sql.transaction(() => {
      const source = this.host.getNode(input.sourceId),
        target = this.host.getNode(input.targetId);
      if (!source || source.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
      if (source.id === target.id) throw Error(t('请选择另一张卡片。'));
      if (source.revision !== input.revision) throw Error(t('来源正文已改变，请重新选择。'));
      const section = input.section === 'answer' ? 'answer' : 'question';
      const text = section === 'answer' ? source.answer : source.content;
      const from = Math.floor(input.from),
        to = Math.floor(input.to);
      if (from < 0 || to <= from || from >= text.length || to > text.length) throw Error(t('锚点区间为空。'));
      if (!text.slice(from, to).trim()) throw Error(t('选区为空。'));
      const anchor: Anchor = {
        ...makeAnchor(text, from, to, section === 'answer' ? 'answer' : undefined),
        highlight: input.prerequisite ? 'prerequisite' : 'related',
      };
      if (input.prerequisite) {
        if (!this.writePrerequisiteAnchor(source.id, target.id, anchor)) throw Error(t('先修关系不存在。'));
      } else saveRelatedHighlight(this.host.sql, source.id, target.id, anchor, input.relation);
      return { quote: anchor.quote, start: from };
    });
  }

  removeHighlight(input: { id: string; sourceId?: string; prerequisite?: true }): boolean {
    const card = this.host.getNode(input.id);
    if (!card || card.kind === 'folder') throw Error(t('卡片不存在。'));
    if (input.sourceId) {
      const source = this.host.getNode(input.sourceId);
      if (!source || source.kind === 'folder') throw Error(t('来源卡片已删除。'));
      const [parentId, childId] = [source.id, card.id].sort();
      return this.host.sql.transaction(() => {
        if (input.prerequisite) return this.writePrerequisiteAnchor(source.id, card.id, null);
        const existing = this.host.sql
          .query(
            "SELECT 1 FROM card_relations WHERE kind='related' AND parent_id=? AND child_id=? AND source_id=? AND anchor IS NOT NULL",
          )
          .get(parentId, childId, source.id);
        if (!existing) return false;
        saveRelatedHighlight(this.host.sql, source.id, card.id, null);
        return true;
      });
    }
    return (
      Number(
        this.host.sql.query('UPDATE nodes SET anchor=NULL WHERE id=? AND anchor IS NOT NULL').run(card.id).changes,
      ) > 0
    );
  }

  anchors(id: string): { id: string; anchor: Anchor }[] {
    const children = this.host.sql
      .query(
        "SELECT id,anchor,kind FROM nodes WHERE source_id=? AND kind IN ('material','cloze','topic') AND anchor IS NOT NULL AND deleted_at IS NULL",
      )
      .all(id)
      .map(row => {
        const anchor = JSON.parse(String(row.anchor));

        return {
          id: String(row.id),
          anchor: { ...anchor, nodeId: String(row.id), highlight: highlightOfKind(String(row.kind), anchor.highlight) },
        };
      });
    return [
      ...children,
      ...this.directedHighlights(id),
      ...this.prerequisiteAnchors(id).flatMap(row => {
        if (!row.anchor) return [];
        const anchor = JSON.parse(row.anchor) as Anchor;
        return [{ id: row.id, anchor: { ...anchor, nodeId: row.id, highlight: 'prerequisite' as const } }];
      }),
    ];
  }

  private directedHighlights(sourceId: string): { id: string; anchor: Anchor }[] {
    const target = 'CASE WHEN r.source_id=r.parent_id THEN r.child_id ELSE r.parent_id END';
    return this.host.sql
      .query(`
      SELECT ${target} AS targetId,r.anchor
      FROM card_relations r JOIN nodes n ON n.id=${target}
      WHERE r.kind='related' AND r.source_id=? AND r.anchor IS NOT NULL AND n.deleted_at IS NULL
    `)
      .all(sourceId)
      .map(row => {
        const anchor = JSON.parse(String(row.anchor));
        return { id: String(row.targetId), anchor: { ...anchor, nodeId: String(row.targetId), highlight: 'related' } };
      });
  }

  private prerequisiteAnchors(sourceId: string, targetId?: string) {
    return this.host.sql
      .query(`
      SELECT target.id,o.dependent_id AS dependentId,o.prerequisite_id AS prerequisiteId,
        CASE WHEN o.dependent_id=? THEN o.dependent_anchor ELSE o.prerequisite_anchor END AS anchor
      FROM card_dependency_overrides o
      JOIN nodes target ON target.id=CASE WHEN o.dependent_id=? THEN o.prerequisite_id ELSE o.dependent_id END
      WHERE (o.dependent_id=? OR o.prerequisite_id=?) AND o.mode='require' AND target.deleted_at IS NULL
        AND target.kind<>'folder' AND (? IS NULL OR target.id=?)
    `)
      .all(sourceId, sourceId, sourceId, sourceId, targetId ?? null, targetId ?? null) as unknown as {
      id: string;
      dependentId: string;
      prerequisiteId: string;
      anchor: string | null;
    }[];
  }

  private writePrerequisiteAnchor(sourceId: string, targetId: string, anchor: Anchor | null, publish = true): boolean {
    const edge = this.prerequisiteAnchors(sourceId, targetId)[0];
    if (!edge) return false;
    const column = sourceId === edge.dependentId ? 'dependent_anchor' : 'prerequisite_anchor';
    const encoded = anchor ? JSON.stringify(anchor) : null;
    const changed = this.host.sql
      .query(`UPDATE card_dependency_overrides SET ${column}=? WHERE dependent_id=? AND prerequisite_id=?
      AND ${column} IS NOT ?`)
      .run(encoded, edge.dependentId, edge.prerequisiteId, encoded).changes;
    if (changed && publish) recordPrerequisiteRelation(this.host.sql, edge.dependentId, edge.prerequisiteId);
    return true;
  }

  applyAnchorRanges(source: Material, content: string, answer: string, ranges: AnchorRangeUpdate[]): Set<string> {
    const done = new Set<string>();
    for (const entry of ranges) {
      const row =
        entry.directed === 'prerequisite'
          ? this.prerequisiteAnchors(source.id, entry.id)[0]
          : entry.directed
            ? this.host.sql
                .query(`SELECT r.anchor FROM card_relations r JOIN nodes n ON n.id=?
            WHERE r.kind='related' AND r.source_id=? AND r.parent_id=? AND r.child_id=? AND n.deleted_at IS NULL`)
                .get(entry.id, source.id, ...[source.id, entry.id].sort())
            : this.host.sql
                .query('SELECT anchor FROM nodes WHERE id=? AND COALESCE(source_id,parent_id)=? AND deleted_at IS NULL')
                .get(entry.id, source.id);
      if (!row || (!row.anchor && entry.expected === undefined)) continue;
      let anchor: Anchor | null;
      try {
        anchor = row.anchor ? (JSON.parse(String(row.anchor)) as Anchor) : null;
      } catch {
        continue;
      }
      const section = entry.section ?? anchor?.section ?? 'question';
      if (anchor && (anchor.section ?? 'question') !== section) continue;
      const previous = section === 'answer' ? source.answer : source.content;
      if (anchor?.stamp && anchor.stamp !== documentStamp(previous)) continue;

      const current = anchor ? anchorRanges(anchor) : [];
      if (
        entry.expected !== undefined &&
        (current.length !== entry.expected.length ||
          current.some(({ start, end }, i) => start !== entry.expected![i]?.start || end !== entry.expected![i]?.end))
      )
        continue;
      const text = section === 'answer' ? answer : content;
      const next = entry.ranges
        .map(range => ({
          start: Math.max(0, Math.floor(range.start)),
          end: Math.min(text.length, Math.floor(range.end)),
        }))
        .filter(range => range.end > range.start)
        .sort((left, right) => left.start - right.start);
      const first = next[0],
        last = next.at(-1);
      const rebuilt: Anchor | null =
        first && last
          ? {
              ...anchor,
              ...makeAnchor(text, first.start, last.end, section === 'answer' ? section : undefined),
              ranges: next,
              quote: next.map(range => text.slice(range.start, range.end)).join(''),
              ...(entry.directed
                ? { highlight: entry.directed === 'prerequisite' ? ('prerequisite' as const) : ('related' as const) }
                : {}),
            }
          : null;
      const encoded = rebuilt ? JSON.stringify(rebuilt) : null;
      if (entry.directed === 'prerequisite')
        this.writePrerequisiteAnchor(source.id, entry.id, rebuilt, entry.expected !== undefined);
      else if (entry.directed) {
        if (entry.expected !== undefined) saveRelatedHighlight(this.host.sql, source.id, entry.id, rebuilt);
        else
          this.host.sql
            .query(
              "UPDATE card_relations SET anchor=? WHERE kind='related' AND source_id=? AND parent_id=? AND child_id=?",
            )
            .run(encoded, source.id, ...[source.id, entry.id].sort());
      } else {
        this.host.sql.query('UPDATE nodes SET anchor=? WHERE id=?').run(encoded, entry.id);
      }
      done.add((entry.directed === 'prerequisite' ? 'p:' : entry.directed ? 'r:' : 'n:') + entry.id);
    }
    return done;
  }

  hasSourceAnchors(sourceId: string): boolean {
    if (
      this.host.sql
        .query('SELECT 1 FROM nodes WHERE source_id=? AND anchor IS NOT NULL AND deleted_at IS NULL LIMIT 1')
        .get(sourceId)
    )
      return true;
    if (
      this.host.sql
        .query(
          'SELECT 1 FROM nodes WHERE parent_id=? AND source_id IS NULL AND anchor IS NOT NULL AND deleted_at IS NULL LIMIT 1',
        )
        .get(sourceId)
    )
      return true;
    if (
      this.host.sql
        .query("SELECT 1 FROM card_relations WHERE kind='related' AND source_id=? AND anchor IS NOT NULL LIMIT 1")
        .get(sourceId)
    )
      return true;
    if (
      this.host.sql
        .query(
          "SELECT 1 FROM card_dependency_overrides WHERE mode='require' AND ((dependent_id=? AND dependent_anchor IS NOT NULL) OR (prerequisite_id=? AND prerequisite_anchor IS NOT NULL)) LIMIT 1",
        )
        .get(sourceId, sourceId)
    )
      return true;
    return false;
  }

  remapChildAnchors(
    parentId: string,
    oldContent: string,
    newContent: string,
    oldAnswer: string,
    newAnswer: string,
    skip?: ReadonlySet<string>,
  ): void {
    if (oldContent === newContent && oldAnswer === newAnswer) return;
    const remapStored = (raw: string): Anchor | null | undefined => {
      let anchor: Anchor;
      try {
        anchor = JSON.parse(raw) as Anchor;
      } catch {
        return undefined;
      }
      const answer = anchor.section === 'answer';
      const before = answer ? oldAnswer : oldContent,
        after = answer ? newAnswer : newContent;
      return before === after ? undefined : remapAnchor(before, after, anchor);
    };
    const rows = this.host.sql
      .query(
        'SELECT id,anchor FROM nodes WHERE (source_id=? OR (source_id IS NULL AND parent_id=?)) AND anchor IS NOT NULL AND deleted_at IS NULL',
      )
      .all(parentId, parentId) as Array<{ id: string; anchor: string }>;
    for (const row of rows) {
      if (skip?.has('n:' + row.id)) continue;
      const next = remapStored(String(row.anchor));
      if (next !== undefined)
        this.host.sql.query('UPDATE nodes SET anchor=? WHERE id=?').run(next ? JSON.stringify(next) : null, row.id);
    }

    const directed = this.host.sql
      .query(`SELECT parent_id AS parentId,child_id AS childId,anchor FROM card_relations
      WHERE kind='related' AND source_id=? AND anchor IS NOT NULL`)
      .all(parentId) as Array<{ parentId: string; childId: string; anchor: string }>;
    for (const row of directed) {
      const target = row.parentId === parentId ? row.childId : row.parentId;
      if (skip?.has('r:' + target)) continue;
      const next = remapStored(String(row.anchor));
      if (next !== undefined) {
        this.host.sql
          .query("UPDATE card_relations SET anchor=? WHERE parent_id=? AND child_id=? AND kind='related'")
          .run(next ? JSON.stringify(next) : null, row.parentId, row.childId);
      }
    }
    for (const row of this.prerequisiteAnchors(parentId)) {
      if (!row.anchor || skip?.has('p:' + row.id)) continue;
      const next = remapStored(String(row.anchor));
      if (next !== undefined) this.writePrerequisiteAnchor(parentId, row.id, next, false);
    }
  }

  private highlightAnchors(id: string, section: 'question' | 'answer'): Map<string, string> {
    const rows = this.host.sql
      .query(`SELECT id,anchor FROM nodes
      WHERE (source_id=? OR (source_id IS NULL AND parent_id=?)) AND anchor IS NOT NULL AND deleted_at IS NULL
        AND COALESCE(json_extract(anchor,'$.section'),'question')=?`)
      .all(id, id, section);
    return new Map(rows.map(row => [String(row.id), String(row.anchor)]));
  }

  private directedAnchors(id: string, section: 'question' | 'answer'): Map<string, string> {
    const rows = this.host.sql
      .query(
        'SELECT n.id,r.anchor FROM card_relations r ' +
          'JOIN nodes n ON n.id=CASE WHEN r.parent_id=? THEN r.child_id ELSE r.parent_id END AND n.deleted_at IS NULL ' +
          "WHERE r.kind='related' AND r.source_id=? AND r.anchor IS NOT NULL " +
          "AND COALESCE(json_extract(r.anchor,'$.section'),'question')=?",
      )
      .all(id, id, section);
    return new Map(rows.map(row => [String(row.id), String(row.anchor)]));
  }

  private publishDirectedAnchor(sourceId: string, targetId: string): void {
    const [a, b] = [sourceId, targetId].sort();
    recordRelatedRelation(this.host.sql, a, b);
  }

  private saveEditedDocument(node: Material, key: 'content' | 'answer', document: AttachmentDocument): number {
    const documents = { ...node.documents!, [key]: document };
    return this.host.save({
      id: node.id,
      revision: node.revision,
      content: documents.content.text,
      answer: documents.answer.text,
      documents,
    }).revision;
  }

  private writeHighlightSource(id: string, sourceId: string, anchor: Anchor): void {
    this.host.sql
      .query('UPDATE nodes SET source_id=?,anchor=?,updated_at=? WHERE id=?')
      .run(sourceId, JSON.stringify(anchor), new Date().toISOString(), id);
  }
}
