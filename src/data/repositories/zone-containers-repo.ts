/** 管理复习牌组与体系文件夹及其独立卡片归属。 */
import { randomUUID } from 'node:crypto';
import { t } from '../../core/i18n';
import {
  type ChildrenPage,
  type DirectoryBranch,
  type TreeNode,
  type ZoneContainerRemoval,
  type ZoneKind,
} from '../../core/model';
import type { SqlCore } from '../connection';
import { recordMemoryEvent, recordMemoryEvents, systemCardProjection, type MemoryEdge } from '../../sync/op-reducers';
import {
  assertZoneMoveNotBlockedByHold,
  cardRows,
  containerRows,
  displayNode,
  hasRawZoneChildren,
  titleText,
  treeNode,
  zoneBranchesSql,
  zoneChildrenSql,
  zoneTables,
  type Positioned,
  type TreeRow,
  type ZoneTables,
} from './zone-container-queries';

export class ZoneContainersRepository {
  constructor(private readonly sql: SqlCore) {}

  listContainers(zone: ZoneKind): TreeNode[] {
    const rows = this.sql
      .query(`${containerRows(zoneTables(zone), true)} ORDER BY c.parent_id,c.position,c.id`)
      .all() as TreeRow[];
    return rows.map(treeNode);
  }

  children(
    zone: ZoneKind,
    parentId: string | null = null,
    cursor: ChildrenPage['cursor'] = null,
    limit = 150,
    reviewTreeContinuation = false,
  ): ChildrenPage {
    const tables = zoneTables(zone);
    const max = reviewTreeContinuation && zone === 'review' && parentId && cursor ? 2048 : 250;
    const pageSize = Math.max(1, Math.min(max, limit));
    const args: (string | number | null)[] = [parentId];
    if (parentId !== null) args.push(parentId);
    if (cursor) {
      const isContainer = this.sql.query(`SELECT 1 FROM ${tables.containers} WHERE id=?`).get(cursor.id);
      args.push(isContainer ? 0 : 1, cursor.position, cursor.id);
    }
    const query = this.sql.query(zoneChildrenSql(zone, tables, parentId !== null, Boolean(cursor)));
    const expanded = pageSize > 250;
    const rows = expanded ? query.iterate(...args, pageSize + 1) : query.all(...args, pageSize + 1);
    const items: TreeNode[] = [];
    let titleBytes = 0;
    for (const row of rows as Iterable<TreeRow>) {
      // 扩大续页时按 UTF-16 限制标题总量。超限首行仍完整返回，读到额外一行才续页。
      if (expanded) titleBytes += row.title.length * 2;
      const last = items.at(-1);
      if (last && (items.length === pageSize || titleBytes > 4 * 1024 * 1024))
        return { items, cursor: { position: last.position, id: last.id } };
      items.push(displayNode(row));
    }
    return { items, cursor: null };
  }

  branches(zone: ZoneKind): DirectoryBranch[] {
    const rows = this.sql.query(zoneBranchesSql(zone, zoneTables(zone))).all() as TreeRow[];
    const groups = new Map<string | null, TreeNode[]>();
    for (const row of rows) {
      const items = groups.get(row.parentId);
      if (items) items.push(displayNode(row));
      else groups.set(row.parentId, [displayNode(row)]);
    }
    return [...groups].map(([parentId, items]) => ({ parentId, items }));
  }

  path(zone: ZoneKind, id: string): TreeNode[] {
    const tables = zoneTables(zone);
    const readContainer = this.sql.query(`${containerRows(tables)} AND c.id=?`);
    const readCard = this.sql.query(`${cardRows(tables)} AND n.id=?`);
    let row = ((tables.isContainerId(id) ? readContainer.get(id) : undefined) ?? readCard.get(id)) as
      | TreeRow
      | undefined;
    const path: TreeNode[] = [],
      seen = new Set<string>();
    while (row) {
      if (seen.has(row.id)) throw Error(t('目录包含循环。'));
      seen.add(row.id);
      path.push(treeNode(row));
      if (row.parentId === null) row = undefined;
      else if (tables.isContainerId(row.parentId)) row = readContainer.get(row.parentId) as TreeRow | undefined;
      else row = readCard.get(row.parentId) as TreeRow | undefined;
    }
    return path.reverse();
  }

  createContainer(zone: ZoneKind, title: string, parentId: string | null = null): string {
    const tables = zoneTables(zone),
      name = titleText(title);
    return this.sql.transaction(() => {
      if (parentId !== null) this.requireContainer(tables, parentId);
      const id = tables.defaultId.split(':')[0] + ':' + randomUUID(),
        now = Date.now();
      const position = Number(
        this.sql
          .query(`SELECT MAX(COALESCE(MAX(position),0),0)+1 AS next FROM ${tables.containers}
        WHERE parent_id IS ? AND deleted_at IS NULL`)
          .get(parentId)!.next,
      );
      this.sql
        .query(`INSERT INTO ${tables.containers}(id,parent_id,title,position,created_at,updated_at)
        VALUES(?,?,?,?,?,?)`)
        .run(id, parentId, name, position, now, now);
      this.recordContainer(tables, id, now);
      return id;
    });
  }

  renameContainer(zone: ZoneKind, id: string, title: string): void {
    const tables = zoneTables(zone),
      name = titleText(title);
    this.sql.transaction(() => {
      const now = Date.now();
      if (
        !this.sql
          .query(`UPDATE ${tables.containers} SET title=?,updated_at=? WHERE id=? AND deleted_at IS NULL`)
          .run(name, now, id).changes
      )
        throw Error(t('目标位置不存在。'));
      this.recordContainer(tables, id, now);
    });
  }

  moveContainer(zone: ZoneKind, id: string, parentId: string | null, peerId?: string, after = false): void {
    const tables = zoneTables(zone);
    this.requireMovable(tables, id);
    this.sql.transaction(() => {
      const node = this.requireContainer(tables, id);
      if (parentId !== null) {
        this.requireContainer(tables, parentId);
        if (this.path(zone, parentId).some(ancestor => ancestor.id === id))
          throw Error(t('无法移动到自身或自己的下级。'));
      }
      if (peerId === undefined && node.parentId === parentId) return;
      const siblings = this.sql
        .query(`SELECT id,position FROM ${tables.containers}
        WHERE parent_id IS ? AND deleted_at IS NULL ORDER BY position,id`)
        .all(parentId) as Positioned[];
      const ordered = siblings.filter(sibling => sibling.id !== id && sibling.id !== tables.defaultId);
      let index = ordered.length;
      if (peerId === tables.defaultId && parentId === null) index = 0;
      else if (peerId !== undefined) {
        const peer = ordered.findIndex(sibling => sibling.id === peerId);
        if (peer < 0) throw Error(t('目标位置不存在。'));
        index = peer + Number(after);
      }
      ordered.splice(index, 0, node);
      const write = this.sql.query(`UPDATE ${tables.containers} SET parent_id=?,position=?,updated_at=? WHERE id=?`);
      const now = Date.now();
      ordered.forEach((sibling, position) => {
        if (sibling.position === position && (sibling.id !== id || node.parentId === parentId)) return;
        write.run(parentId, position, now, sibling.id);
        this.recordContainer(tables, sibling.id, now);
      });
    });
  }

  removeContainer(zone: ZoneKind, id: string, onlyIfEmpty = false): ZoneContainerRemoval {
    const tables = zoneTables(zone);
    this.requireMovable(tables, id);
    return this.sql.transaction(() => {
      this.requireContainer(tables, id);
      if (onlyIfEmpty && hasRawZoneChildren(this.sql, tables, id)) throw Error(t('容器已有内容，无法撤销新建。'));
      const subtree = `WITH RECURSIVE subtree(id) AS (
        SELECT ? UNION SELECT c.id FROM ${tables.containers} c JOIN subtree s ON c.parent_id=s.id WHERE c.deleted_at IS NULL
      )`;
      const now = Date.now();
      const containers = this.sql
        .query(`${subtree}
        SELECT c.id,c.parent_id AS parentId,c.title,c.position FROM ${tables.containers} c
        JOIN subtree s ON s.id=c.id ORDER BY c.id`)
        .all(id) as ZoneContainerRemoval['containers'];
      const cards = this.sql
        .query(`${subtree}
        SELECT node_id AS id,${tables.containerId} AS containerId,${zone === 'system' ? 'position' : 'NULL'} AS position,
          ${zone === 'system' ? 'parent_card_id' : 'NULL'} AS parentCardId
        FROM ${tables.memberships} WHERE ${tables.containerId} IN (SELECT id FROM subtree)`)
        .all(id) as ZoneContainerRemoval['cards'];
      const deckSettings =
        zone === 'review'
          ? (this.sql
              .query(`${subtree} SELECT folder_id AS folderId,overrides,updated_at AS updatedAt
          FROM deck_settings WHERE folder_id IN (SELECT id FROM subtree)`)
              .all(id) as ZoneContainerRemoval['deckSettings'])
          : [];
      if (zone === 'system') {
        this.sql
          .query(`${subtree} UPDATE system_cards SET folder_id=?,parent_card_id=NULL,updated_at=?
          WHERE folder_id IN (SELECT id FROM subtree)`)
          .run(id, tables.defaultId, now);
      } else {
        this.sql
          .query(`${subtree} UPDATE review_cards SET review_deck_id=?
          WHERE review_deck_id IN (SELECT id FROM subtree)`)
          .run(id, tables.defaultId);
        this.sql.query(`${subtree} DELETE FROM deck_settings WHERE folder_id IN (SELECT id FROM subtree)`).run(id);
      }
      this.sql
        .query(
          `${subtree} UPDATE ${tables.containers} SET deleted_at=?,updated_at=? WHERE id IN (SELECT id FROM subtree)`,
        )
        .run(id, now, now);
      for (const container of containers)
        recordMemoryEvent(
          this.sql,
          {
            scope: tables.containerScope,
            a: container.id,
            b: '__container__',
            state: 'off',
            payload: {},
          },
          now,
        );
      for (const card of cards) {
        if (zone === 'system' && card.parentCardId)
          recordMemoryEvent(
            this.sql,
            { scope: 'system_card_parent', a: card.id, b: card.parentCardId, state: 'off', payload: {} },
            now,
          );
        this.recordMembership(tables, card.id, tables.defaultId, now, card.position ?? undefined);
      }
      return { containers, cards, deckSettings };
    });
  }

  restoreContainer(zone: ZoneKind, snapshot: ZoneContainerRemoval): void {
    const tables = zoneTables(zone);
    if (!snapshot || !Array.isArray(snapshot.containers) || !Array.isArray(snapshot.cards))
      throw Error(t('无效请求。'));
    this.sql.transaction(() => {
      const now = Date.now();
      const restoringIds = new Map(snapshot.containers.map(item => [item.id, now] as const));
      const writeContainer = this.sql.query(
        `UPDATE ${tables.containers} SET deleted_at=NULL,parent_id=?,title=?,position=?,updated_at=? WHERE id=?`,
      );
      const aliveParent = this.sql.query(`SELECT 1 FROM ${tables.containers} WHERE id=? AND deleted_at IS NULL`);
      for (const container of snapshot.containers) {
        if (!tables.isContainerId(container.id) || container.id === tables.defaultId) throw Error(t('无效请求。'));
        const parentId =
          container.parentId && !restoringIds.has(container.parentId) && !aliveParent.get(container.parentId)
            ? null
            : container.parentId;
        writeContainer.run(parentId, container.title, container.position, now, container.id);
      }
      for (const container of snapshot.containers) this.recordContainer(tables, container.id, now);
      const projection = zone === 'system' ? systemCardProjection(this.sql) : null;
      if (projection) {
        // 各文件夹的事件时钟独立；同一刻撤销也必须让归属不早于各自的恢复事件。
        const stamps = this.sql.query(`SELECT a_id,MAX(updated_at) AS stamp FROM memory_events
          WHERE scope='system_folder' AND b_id='__container__' AND a_id IN (SELECT value FROM json_each(?)) GROUP BY a_id`);
        for (const row of stamps.iterate(JSON.stringify([...restoringIds.keys()])))
          restoringIds.set(String(row.a_id), Number(row.stamp));
      }
      const aliveCard =
        this.sql.query(`SELECT ${zone === 'system' ? 'm.parent_card_id' : 'NULL'} AS previous_parent FROM ${tables.memberships} m JOIN nodes n ON n.id=m.node_id
        WHERE m.node_id=? AND n.kind='${tables.cardKind}' AND n.deleted_at IS NULL`);
      const writeCard =
        zone === 'system'
          ? this.sql.query(
              `UPDATE ${tables.memberships} SET ${tables.containerId}=?,parent_card_id=?,position=?,updated_at=? WHERE node_id=?`,
            )
          : this.sql.query(`UPDATE ${tables.memberships} SET ${tables.containerId}=? WHERE node_id=?`);
      for (const card of snapshot.cards) {
        const current = aliveCard.get(card.id);
        if (!current || !aliveParent.get(card.containerId)) continue;
        if (zone === 'system') {
          const parentCardId = card.parentCardId && aliveCard.get(card.parentCardId) ? card.parentCardId : null;
          writeCard.run(card.containerId, parentCardId, card.position ?? 0, now, card.id);
          const revivedAt = restoringIds.get(card.containerId) ?? now;
          this.recordMembership(tables, card.id, card.containerId, revivedAt, card.position ?? undefined);
          if (!parentCardId) projection?.add('system_card', card.id);
          if (parentCardId) this.recordCardParent(card.id, parentCardId, now);
          else if (current.previous_parent) this.recordCardParent(card.id, String(current.previous_parent), now, 'off');
        } else {
          writeCard.run(card.containerId, card.id);
          this.recordMembership(tables, card.id, card.containerId, now);
        }
      }
      projection?.flush();
      if (zone === 'review' && Array.isArray(snapshot.deckSettings)) {
        const writeSetting = this.sql.query(
          'INSERT OR REPLACE INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)',
        );
        for (const setting of snapshot.deckSettings) {
          if (aliveParent.get(setting.folderId)) writeSetting.run(setting.folderId, setting.overrides, now);
        }
      }
    });
  }

  moveCards(zone: ZoneKind, cardIds: readonly string[], containerId: string, peerId?: string, after = false): void {
    const tables = zoneTables(zone),
      ids = [...new Set(cardIds)];
    this.sql.transaction(() => {
      if (!ids.length) return;
      assertZoneMoveNotBlockedByHold(this.sql, ids);
      if (zone === 'review') {
        this.requireContainer(tables, containerId);
        const read = this.sql.query(`${cardRows(tables)} AND n.id=?`);
        for (const id of ids) if (!read.get(id)) throw Error(t('卡片不存在。'));
        if (peerId !== undefined) {
          const peer = read.get(peerId);
          if (peer?.parentId !== containerId || ids.includes(peerId)) throw Error(t('目标位置不存在。'));
        }
        const write = this.sql.query('UPDATE review_cards SET review_deck_id=? WHERE node_id=? AND review_deck_id<>?');
        const now = Date.now();
        for (const id of ids) {
          if (write.run(containerId, id, containerId).changes) this.recordMembership(tables, id, containerId, now);
        }
      } else this.placeSystemCards(tables, ids, containerId, peerId, after);
    });
  }

  systemFolderCounts(): Record<string, number> {
    const rows = this.sql
      .query(`WITH RECURSIVE descendants(ancestor,id) AS (
      SELECT id,id FROM system_folders WHERE deleted_at IS NULL
      UNION
      SELECT d.ancestor,f.id FROM descendants d JOIN system_folders f ON f.parent_id=d.id WHERE f.deleted_at IS NULL
    ), direct AS (
      SELECT m.folder_id,COUNT(*) AS count FROM system_cards m JOIN nodes n ON n.id=m.node_id
      WHERE n.kind='material' AND n.deleted_at IS NULL AND m.parent_card_id IS NULL GROUP BY m.folder_id
    )
    SELECT d.ancestor AS id,COALESCE(SUM(c.count),0) AS count
    FROM descendants d LEFT JOIN direct c ON c.folder_id=d.id GROUP BY d.ancestor`)
      .all();
    return Object.fromEntries(rows.map(row => [String(row.id), Number(row.count)]));
  }

  private recordContainer(zone: ZoneTables, id: string, at: number): void {
    const payload = this.sql
      .query(`SELECT title,parent_id AS parentId,position FROM ${zone.containers} WHERE id=?`)
      .get(id)!;
    recordMemoryEvent(this.sql, { scope: zone.containerScope, a: id, b: '__container__', state: 'on', payload }, at);
  }

  private recordMembership(zone: ZoneTables, id: string, containerId: string, at: number, position?: number): void {
    const payload = position === undefined ? { containerId } : { containerId, position };
    recordMemoryEvent(this.sql, { scope: zone.membershipScope, a: id, b: '__membership__', state: 'on', payload }, at);
  }

  private recordCardParent(childId: string, parentCardId: string, at: number, state: 'on' | 'off' = 'on'): void {
    recordMemoryEvent(this.sql, { scope: 'system_card_parent', a: childId, b: parentCardId, state, payload: {} }, at);
  }

  private requireContainer(zone: ZoneTables, id: string): Positioned & { parentId: string | null } {
    const node = this.sql
      .query(`SELECT id,parent_id AS parentId,position FROM ${zone.containers} WHERE id=? AND deleted_at IS NULL`)
      .get(id) as (Positioned & { parentId: string | null }) | undefined;
    if (!node) throw Error(t('目标位置不存在。'));
    return node;
  }

  private requireMovable(zone: ZoneTables, id: string): void {
    if (id === zone.defaultId) throw Error(t('默认容器不能移动或删除。'));
  }

  private placeSystemCards(
    tables: ZoneTables,
    ids: string[],
    containerId: string,
    peerId?: string,
    after = false,
  ): void {
    const now = Date.now();

    const read = this.sql.query(`${cardRows(tables)} AND n.id=?`);
    for (const id of ids) {
      if (!read.get(id)) throw Error(t('卡片不存在。'));
    }

    const folderRow = this.sql.query('SELECT 1 FROM system_folders WHERE id=? AND deleted_at IS NULL').get(containerId);
    if (folderRow) {
      const readParentCard = this.sql.query('SELECT parent_card_id FROM system_cards WHERE node_id=?');
      const clearParentEvent = (cardId: string) => {
        const prev = readParentCard.get(cardId) as { parent_card_id: string | null } | undefined;
        if (prev?.parent_card_id) this.recordCardParent(cardId, prev.parent_card_id, now, 'off');
      };
      const write = this.sql.query(
        'UPDATE system_cards SET folder_id=?,parent_card_id=NULL,position=?,updated_at=? WHERE node_id=?',
      );
      if (peerId === undefined) {
        let position = Number(
          this.sql
            .query(
              'SELECT COALESCE(MAX(position),0) AS last FROM system_cards WHERE folder_id=? AND parent_card_id IS NULL',
            )
            .get(containerId)!.last,
        );
        for (const id of ids) {
          clearParentEvent(id);
          write.run(containerId, ++position, now, id);
          this.recordMembership(tables, id, containerId, now, position);
        }
      } else {
        const moved = new Set(ids);
        const ordered = (
          this.sql.query(`${cardRows(tables)} AND c.id=? ORDER BY m.position,n.id`).all(containerId) as TreeRow[]
        ).filter(card => !moved.has(card.id) && card.parentId === containerId);
        const peerAt = ordered.findIndex(card => card.id === peerId);
        if (peerAt < 0) throw Error(t('目标位置不存在。'));
        for (const id of ids) clearParentEvent(id);
        ordered.splice(
          peerAt + Number(after),
          0,
          ...ids.map(id => ({ id, parentId: containerId, folderId: containerId, position: 0, cardRow: 1 }) as TreeRow),
        );
        ordered.forEach((card, position) => {
          write.run(containerId, position, now, card.id);
          this.recordMembership(tables, card.id, containerId, now, position);
        });
      }
      this.moveSystemDescendants(ids, containerId, now);
      return;
    }

    const targetCard = this.sql.query(`${cardRows(tables)} AND n.id=?`).get(containerId) as TreeRow | undefined;
    if (!targetCard) throw Error(t('目标位置不存在。'));
    const movingSet = new Set(ids);
    if (movingSet.has(containerId) || this.path('system', containerId).some(ancestor => movingSet.has(ancestor.id)))
      throw Error(t('无法移动到自身或自己的下级。'));
    const targetFolder = targetCard.folderId!;
    const write = this.sql.query(
      'UPDATE system_cards SET parent_card_id=?,folder_id=?,position=?,updated_at=? WHERE node_id=?',
    );
    if (peerId === undefined) {
      let position = Number(
        this.sql
          .query('SELECT COALESCE(MAX(position),0) AS last FROM system_cards WHERE parent_card_id=?')
          .get(containerId)!.last,
      );
      for (const id of ids) {
        write.run(containerId, targetFolder, ++position, now, id);
        this.recordMembership(tables, id, targetFolder, now, position);
        this.recordCardParent(id, containerId, now);
      }
    } else {
      const ordered = (
        this.sql
          .query(`${cardRows(tables)} AND m.parent_card_id=? ORDER BY m.position,n.id`)
          .all(containerId) as TreeRow[]
      ).filter(card => !movingSet.has(card.id));
      const peerAt = ordered.findIndex(card => card.id === peerId);
      if (peerAt < 0) throw Error(t('目标位置不存在。'));
      ordered.splice(
        peerAt + Number(after),
        0,
        ...ids.map(id => ({ id, parentId: containerId, folderId: targetFolder, position: 0, cardRow: 1 }) as TreeRow),
      );
      ordered.forEach((card, position) => {
        write.run(containerId, targetFolder, position, now, card.id);
        this.recordMembership(tables, card.id, targetFolder, now, position);
        this.recordCardParent(card.id, containerId, now);
      });
    }
    this.moveSystemDescendants(ids, targetFolder, now);
  }

  /** 根卡已写入目标；后代只改变归属，不改变父边和排序。 */
  private moveSystemDescendants(ids: string[], folderId: string, at: number): void {
    const branch = `WITH RECURSIVE sub(id) AS (
      SELECT value FROM json_each(?) UNION SELECT c.node_id FROM system_cards c JOIN sub s ON c.parent_card_id=s.id
    )`;
    const roots = JSON.stringify(ids);
    const rows = this.sql
      .query(
        `${branch} SELECT node_id,position FROM system_cards WHERE node_id IN (SELECT id FROM sub) AND folder_id<>?`,
      )
      .iterate(roots, folderId);
    function* memberships(): Iterable<MemoryEdge> {
      for (const row of rows) {
        const payload = { containerId: folderId, position: Number(row.position) };
        yield { scope: 'system_card', a: String(row.node_id), b: '__membership__', state: 'on', payload };
      }
    }
    recordMemoryEvents(this.sql, memberships(), at);
    this.sql
      .query(`${branch} UPDATE system_cards SET folder_id=?,updated_at=?
      WHERE node_id IN (SELECT id FROM sub) AND folder_id<>?`)
      .run(roots, folderId, at, folderId);
  }
}
