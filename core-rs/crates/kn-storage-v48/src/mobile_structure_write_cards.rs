//! 整树选择写入的卡片恢复、移动与移出写入（容器与删除写入在父模块）。
use super::{
    invalid, live_kind, node_exists, opt_text, required_str, DEFAULT_REVIEW, DEFAULT_SYSTEM,
};
use crate::connection::map_sql_err;
use kn_kernel::KnResult;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;

/// 同父末尾追加位置：卡片写入不得把归一化排名（order）当作 position。
fn next_node_position(tx: &Connection, parent: &str, exclude: &str) -> KnResult<i64> {
    tx.query_row(
        "SELECT COALESCE(MAX(position),0)+1 FROM nodes WHERE deleted_at IS NULL \
         AND parent_id=?1 AND id<>?2",
        params![parent, exclude],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

fn next_system_position(
    tx: &Connection,
    folder: &str,
    parent_card: Option<&str>,
    exclude: &str,
) -> KnResult<i64> {
    tx.query_row(
        "SELECT COALESCE(MAX(position),0)+1 FROM system_cards \
         WHERE folder_id=?1 AND parent_card_id IS ?2 AND node_id<>?3",
        params![folder, parent_card, exclude],
        |r| r.get(0),
    )
    .map_err(map_sql_err)
}

const SYSTEM_CASCADE_SQL: &str = "WITH RECURSIVE tree(nid) AS (SELECT ?1 UNION \
    SELECT sc.node_id FROM system_cards sc JOIN tree t ON sc.parent_card_id=t.nid) \
    UPDATE system_cards SET folder_id=?2, updated_at=?3 WHERE node_id IN (SELECT nid FROM tree) AND node_id<>?1";
const TODO_FOLDER_SQL: &str = "WITH RECURSIVE tree(id,kind,folder_id) AS ( \
    SELECT n.id,n.kind,CASE WHEN n.kind='folder' THEN NULL WHEN p.kind='folder' THEN p.id ELSE p.folder_id END \
    FROM nodes n LEFT JOIN nodes p ON p.id=n.parent_id WHERE n.id=?1 \
    UNION ALL \
    SELECT c.id,c.kind,CASE WHEN c.kind='folder' THEN NULL WHEN t.kind='folder' THEN t.id ELSE t.folder_id END \
    FROM nodes c JOIN tree t ON c.parent_id=t.id WHERE c.deleted_at IS NULL \
    ) UPDATE nodes SET folder_id=(SELECT tree.folder_id FROM tree WHERE tree.id=nodes.id) \
    WHERE id IN (SELECT id FROM tree)";
/// 体系卡片目标归属与父卡：父节点是容器时归入该容器且无父卡，否则保留父卡并使用所属文件夹。
fn system_target(
    tx: &Connection,
    parent: Option<&str>,
    container: Option<&str>,
) -> KnResult<(String, Option<String>)> {
    if let Some(p) = parent {
        let is_folder: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM system_folders WHERE id=?1 AND deleted_at IS NULL)",
                [p],
                |r| r.get(0),
            )
            .map_err(map_sql_err)?;
        if is_folder {
            return Ok((p.to_owned(), None));
        }
        let folder = match container {
            Some(c) => c.to_owned(),
            None => tx
                .query_row(
                    "SELECT folder_id FROM system_cards WHERE node_id=?1",
                    [p],
                    |r| r.get(0),
                )
                .optional()
                .map_err(map_sql_err)?
                .unwrap_or_else(|| DEFAULT_SYSTEM.to_owned()),
        };
        return Ok((folder, Some(p.to_owned())));
    }
    Ok((container.unwrap_or(DEFAULT_SYSTEM).to_owned(), None))
}

fn ensure_live_deck(tx: &Connection, id: &str) -> KnResult<()> {
    let ok: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM review_decks WHERE id=?1 AND deleted_at IS NULL)",
            [id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if ok {
        Ok(())
    } else {
        Err(invalid("目标牌组不存在"))
    }
}

pub(super) fn restore_memory(tx: &Connection, id: &str, deck: &str, now: i64) -> KnResult<()> {
    ensure_live_deck(tx, deck)?;
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM review_cards WHERE node_id=?1)",
            [id],
            |r| r.get(0),
        )
        .map_err(map_sql_err)?;
    if exists {
        tx.execute(
            "UPDATE review_cards SET review_deck_id=?2,revision=revision+1,updated_at=?3 WHERE node_id=?1",
            params![id, deck, now],
        )
        .map_err(map_sql_err)?;
    } else {
        let folder: Option<String> = tx
            .query_row("SELECT folder_id FROM nodes WHERE id=?1", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(map_sql_err)?;
        tx.execute(
            "INSERT INTO review_cards(node_id,algorithm,algorithm_version,state,due_at,enabled,revision,\
             updated_at,stage,review_deck_id,folder_id,eligible) \
             VALUES(?1,'fsrs','ts-fsrs/6.0.0:FSRS-6','{}',NULL,1,0,?2,0,?3,?4,1)",
            params![id, now, deck, folder],
        )
        .map_err(map_sql_err)?;
    }
    Ok(())
}

pub(super) fn restore_card(
    tx: &Connection,
    zone: &str,
    a: &Value,
    now: i64,
    iso: &str,
) -> KnResult<()> {
    let id = required_str(a, "id")?;
    let parent = opt_text(a, "parent");
    let container = opt_text(a, "container");
    match zone {
        "todo" => {
            if node_exists(tx, id)? {
                let (kind, old_parent): (String, Option<String>) = tx
                    .query_row("SELECT kind,parent_id FROM nodes WHERE id=?1", [id], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })
                    .map_err(map_sql_err)?;
                if kind == "folder" {
                    return Err(invalid("卡片恢复目标不是卡片"));
                }
                if old_parent.as_deref() == parent.as_deref() {
                    tx.execute(
                        "UPDATE nodes SET deleted_at=NULL,parent_id=?2,updated_at=?3 WHERE id=?1",
                        params![id, parent, iso],
                    )
                    .map_err(map_sql_err)?;
                } else {
                    let p = parent
                        .as_deref()
                        .or(container.as_deref())
                        .ok_or_else(|| invalid("恢复卡片缺少父节点"))?;
                    let position = next_node_position(tx, p, id)?;
                    tx.execute(
                        "UPDATE nodes SET deleted_at=NULL,parent_id=?2,position=?3,updated_at=?4 WHERE id=?1",
                        params![id, parent, position, iso],
                    )
                    .map_err(map_sql_err)?;
                }
            } else {
                let p = parent
                    .as_deref()
                    .or(container.as_deref())
                    .ok_or_else(|| invalid("恢复卡片缺少父节点"))?;
                let (pkind, pfolder): (String, Option<String>) = tx
                    .query_row(
                        "SELECT kind,folder_id FROM nodes WHERE id=?1 AND deleted_at IS NULL",
                        [p],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .map_err(map_sql_err)?
                    .ok_or_else(|| invalid("恢复卡片父节点不存在"))?;
                let folder = if pkind == "folder" {
                    p.to_owned()
                } else {
                    pfolder.unwrap_or_else(|| "folder:unfiled".to_owned())
                };
                let kind = opt_text(a, "kind").unwrap_or_else(|| "topic".to_owned());
                if kind == "folder" {
                    return Err(invalid("卡片恢复目标不是卡片"));
                }
                let title = opt_text(a, "title").unwrap_or_else(|| id.to_owned());
                let position = next_node_position(tx, p, id)?;
                tx.execute(
                    "INSERT INTO nodes(id,parent_id,kind,title,position,created_at,updated_at,folder_id) \
                     VALUES(?1,?2,?3,?4,?5,?6,?6,?7)",
                    params![id, p, kind, title, position, iso, folder],
                )
                .map_err(map_sql_err)?;
            }
            tx.execute(TODO_FOLDER_SQL, [id]).map_err(map_sql_err)?;
            tx.execute(
                "UPDATE trash SET restored_at=?2 WHERE node_id=?1 AND restored_at IS NULL AND purged_at IS NULL",
                params![id, now],
            )
            .map_err(map_sql_err)?;
        }
        "system" => {
            if !node_exists(tx, id)? {
                return Err(invalid("恢复卡片不存在"));
            }
            tx.execute(
                "UPDATE nodes SET deleted_at=NULL,updated_at=?2 WHERE id=?1",
                params![id, iso],
            )
            .map_err(map_sql_err)?;
            let (folder, parent_card) = system_target(tx, parent.as_deref(), container.as_deref())?;
            let ok: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM system_folders WHERE id=?1 AND deleted_at IS NULL)",
                    [&folder],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?;
            if !ok {
                return Err(invalid("目标体系文件夹不存在"));
            }
            let position = next_system_position(tx, &folder, parent_card.as_deref(), id)?;
            tx.execute(
                "INSERT INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at) \
                 VALUES(?1,?2,?3,?4,?5) ON CONFLICT(node_id) DO UPDATE SET folder_id=excluded.folder_id,\
                 parent_card_id=excluded.parent_card_id,updated_at=excluded.updated_at,\
                 position=CASE WHEN system_cards.folder_id=excluded.folder_id \
                 AND system_cards.parent_card_id IS excluded.parent_card_id \
                 THEN system_cards.position ELSE excluded.position END",
                params![id, folder, parent_card, position, now],
            )
            .map_err(map_sql_err)?;
        }
        "memory" => {
            if !node_exists(tx, id)? {
                return Err(invalid("恢复卡片不存在"));
            }
            tx.execute(
                "UPDATE nodes SET deleted_at=NULL,updated_at=?2 WHERE id=?1",
                params![id, iso],
            )
            .map_err(map_sql_err)?;
            let deck = container
                .or(parent)
                .unwrap_or_else(|| DEFAULT_REVIEW.to_owned());
            restore_memory(tx, id, &deck, now)?;
        }
        _ => return Err(invalid("无效的分区")),
    }
    Ok(())
}

pub(super) fn place_card(
    tx: &Connection,
    zone: &str,
    a: &Value,
    now: i64,
    iso: &str,
) -> KnResult<()> {
    let id = required_str(a, "id")?;
    let parent = opt_text(a, "parent");
    let container = opt_text(a, "container");
    match zone {
        "todo" => {
            if live_kind(tx, id)?.is_none_or(|kind| kind == "folder") {
                return Err(invalid("移动目标不是存活卡片"));
            }
            let p = parent
                .as_deref()
                .or(container.as_deref())
                .ok_or_else(|| invalid("卡片缺少父节点"))?;
            let parent_live: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND deleted_at IS NULL)",
                    [p],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?;
            if !parent_live {
                return Err(invalid("目标父节点不存在"));
            }
            let position = next_node_position(tx, p, id)?;
            tx.execute(
                "UPDATE nodes SET parent_id=?2,\
                 position=CASE WHEN parent_id=?2 THEN position ELSE ?3 END,\
                 revision=revision+1,updated_at=?4 WHERE id=?1",
                params![id, p, position, iso],
            )
            .map_err(map_sql_err)?;
            tx.execute(TODO_FOLDER_SQL, [id]).map_err(map_sql_err)?;
        }
        "system" => {
            if live_kind(tx, id)?.is_none() {
                return Err(invalid("移动目标不是存活卡片"));
            }
            let (folder, parent_card) = system_target(tx, parent.as_deref(), container.as_deref())?;
            let ok: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM system_folders WHERE id=?1 AND deleted_at IS NULL)",
                    [&folder],
                    |r| r.get(0),
                )
                .map_err(map_sql_err)?;
            if !ok {
                return Err(invalid("目标体系文件夹不存在"));
            }
            tx.execute(
                "INSERT OR IGNORE INTO system_cards(node_id,folder_id,parent_card_id,position,updated_at) \
                 VALUES(?1,?2,NULL,0,?3)",
                params![id, folder, now],
            )
            .map_err(map_sql_err)?;
            let position = next_system_position(tx, &folder, parent_card.as_deref(), id)?;
            tx.execute(
                "UPDATE system_cards SET folder_id=?2,parent_card_id=?3,\
                 position=CASE WHEN folder_id=?2 AND parent_card_id IS ?3 THEN position ELSE ?4 END,\
                 updated_at=?5 WHERE node_id=?1",
                params![id, folder, parent_card, position, now],
            )
            .map_err(map_sql_err)?;
            tx.execute(SYSTEM_CASCADE_SQL, params![id, folder, now])
                .map_err(map_sql_err)?;
        }
        "memory" => {
            if live_kind(tx, id)?.is_none() {
                return Err(invalid("移动目标不是存活卡片"));
            }
            let deck = container
                .or(parent)
                .unwrap_or_else(|| DEFAULT_REVIEW.to_owned());
            restore_memory(tx, id, &deck, now)?;
            tx.execute(
                "UPDATE nodes SET revision=revision+1,updated_at=?2 WHERE id=?1",
                params![id, iso],
            )
            .map_err(map_sql_err)?;
        }
        _ => return Err(invalid("无效的分区")),
    }
    Ok(())
}

pub(super) fn remove_card(
    tx: &Connection,
    zone: &str,
    a: &Value,
    now: i64,
    iso: &str,
) -> KnResult<()> {
    let id = required_str(a, "id")?;
    match zone {
        "system" => {
            tx.execute(
                "UPDATE system_cards SET folder_id=?2,parent_card_id=NULL,updated_at=?3 WHERE node_id=?1",
                params![id, DEFAULT_SYSTEM, now],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE system_cards SET parent_card_id=NULL,updated_at=?2 WHERE parent_card_id=?1",
                params![id, now],
            )
            .map_err(map_sql_err)?;
        }
        "memory" => {
            tx.execute(
                "UPDATE review_cards SET review_deck_id=?2,revision=revision+1,updated_at=?3 WHERE node_id=?1",
                params![id, DEFAULT_REVIEW, now],
            )
            .map_err(map_sql_err)?;
            tx.execute(
                "UPDATE nodes SET revision=revision+1,updated_at=?2 WHERE id=?1",
                params![id, iso],
            )
            .map_err(map_sql_err)?;
        }
        _ => return Err(invalid("待办卡片移除应使用删除写入")),
    }
    Ok(())
}
