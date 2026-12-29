/** 还原体系与复习目录、卡片归属和关系，沿用桌面记忆事件。 */
import { DEFAULT_REVIEW_DECK_ID, DEFAULT_SYSTEM_FOLDER_ID } from '../../core/model';
import { normalizeReviewOverrides, TRASH_RETENTION_RANGE } from '../../core/settings';
import { recordMemoryEvent, validRelatedAnchor } from '../../sync/op-reducers';
import type { Repository } from '../database';
import { parseImportedSettings, validateImportedDecks } from './import-parameters';
import { bindRelationTarget } from './relation-transfer';
import { check, object, ordered, rows, key, text, number, type Row } from './android-values';

export function androidZones(db: Repository, root: Row, decks: Map<string, Row>, system: Map<string, Row>) {
  const now = Date.now();
  for (const [items, scope, table, standard, prefix] of [
    [decks, 'review_deck', 'review_decks', DEFAULT_REVIEW_DECK_ID, 'review-deck:'],
    [system, 'system_folder', 'system_folders', DEFAULT_SYSTEM_FOLDER_ID, 'system-folder:'],
  ] as const) {
    const insert = db.query(
      `INSERT INTO ${table}(id,parent_id,title,position,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
    );
    for (const id of ordered(items, 'parentId')) {
      const row = items.get(id)!;
      const parentId = row.parentId == null ? null : key(row.parentId);
      const title = text(row.title);
      check(title.trim() && id.startsWith(prefix) && id.length > prefix.length);
      const position = id === standard ? -999999 : number(row.position, -999998);
      if (id === standard) {
        check(parentId === null);
        db.query(`UPDATE ${table} SET title=? WHERE id=?`).run(title, id);
      } else insert.run(id, parentId, title, position, now, now);
      recordMemoryEvent(
        db,
        { scope, a: id, b: '__container__', state: 'on', payload: { title, parentId, position } },
        now,
      );
    }
  }
  // 仅复制桌面允许迁移的学习参数，忽略端点、身份和设备偏好。
  if (root.settings != null) {
    const fields = parseImportedSettings(JSON.stringify(root.settings));
    // 独立还原必须沿用原库的保留期，避免首次启动按默认天数提前清空。
    const days = (root.settings as { trashRetentionDays?: unknown }).trashRetentionDays;
    if (days !== undefined) {
      check(
        typeof days === 'number' &&
          Number.isInteger(days) &&
          days >= TRASH_RETENTION_RANGE[0] &&
          days <= TRASH_RETENTION_RANGE[1],
      );
      db.setSetting('studySettings', { ...fields, trashRetentionDays: days });
    } else db.setSetting('studySettings', fields);
  }
  const preset = db.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)');
  for (const [id, data] of Object.entries(object(root.deckSettings ?? {}))) {
    // 安卓旧版沿用数字牌组标识的覆盖参数；桌面库同样保留这类无对应牌组的历史行，不参与继承但必须原样带过。
    check(decks.has(id) || /^\d{1,32}$/.test(id));
    const values = normalizeReviewOverrides(object(data));
    if (values) preset.run(id, JSON.stringify(values), now);
  }
  validateImportedDecks(db.db);
  db.setSetting('dailyLimitValuesV1', true);
}

export function androidLinks(db: Repository, root: Row, cards: Map<string, Row>, system: Map<string, Row>) {
  const target = bindRelationTarget(db);
  const add = target.addCard();
  let index = 0;
  for (const id of ordered(cards, 'systemParentId')) {
    const card = cards.get(id)!;
    const parent = card.systemParentId == null ? null : key(card.systemParentId);
    const folder = card.systemFolderId == null ? null : key(card.systemFolderId);
    if (!folder) {
      check(!parent);
      continue;
    }
    check(system.has(folder) && (!parent || cards.get(parent)?.systemFolderId === folder));
    const position = number(card.systemPosition ?? index++, Number.MIN_SAFE_INTEGER);
    add.run(id, folder, position, Date.now(), parent);
    recordMemoryEvent(db, {
      scope: 'system_card',
      a: id,
      b: '__membership__',
      state: 'on',
      payload: { containerId: folder, position },
    });
    if (parent) recordMemoryEvent(db, { scope: 'system_card_parent', a: id, b: parent, state: 'on', payload: {} });
  }
  const insert = target.addRelation();
  for (const row of rows(root.relations ?? [])) {
    let a = key(row.parentId),
      b = key(row.childId);
    check(a !== b && cards.has(a) && cards.has(b) && row.kind === 'related');
    const source = row.sourceId == null ? null : key(row.sourceId);
    check(!source || source === a || source === b);
    const anchor = row.anchor ?? null;
    check(anchor === null || (source && validRelatedAnchor(anchor)));
    const role = row.relatedRole ?? null;
    check(role === null || role === 'parent' || role === 'child' || role === 'sibling');
    if (a > b && (role === null || role === 'sibling')) [a, b] = [b, a];
    insert.run(a, b, 'related', source, anchor ? JSON.stringify(anchor) : null, role);
    const payload = {
      kind: 'related',
      role,
      ...(a > b ? { reverseSlot: true } : {}),
      ...(source ? { sourceId: source, anchor } : {}),
    };
    recordMemoryEvent(db, { scope: 'relation', a, b, state: 'on', payload });
  }
  const dependency = target.addDependency();
  for (const row of rows(root.prerequisites ?? [])) {
    const a = key(row.dependentId),
      b = key(row.prerequisiteId);
    check(a !== b && cards.has(a) && cards.has(b));
    const { dependentAnchor = null, prerequisiteAnchor = null } = row;
    for (const anchor of [dependentAnchor, prerequisiteAnchor])
      check(anchor === null || validRelatedAnchor(anchor, 'prerequisite'));
    dependency.run(
      b,
      a,
      'require',
      'manual',
      dependentAnchor ? JSON.stringify(dependentAnchor) : null,
      prerequisiteAnchor ? JSON.stringify(prerequisiteAnchor) : null,
    );
    recordMemoryEvent(db, {
      scope: 'prerequisite',
      a,
      b,
      state: 'on',
      payload: { mode: 'require', origin: 'manual', dependentAnchor, prerequisiteAnchor },
    });
  }
}
