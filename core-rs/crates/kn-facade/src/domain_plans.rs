//! 编辑、生命周期与队列计划的跨端参数适配。
use super::{parse, to_val, KnError, KnResult, Value};
use kn_domain::card_state_plan;
use kn_domain::search_prefix::{escape_like_text, parse_card_search};
use kn_domain::search_syntax::{parse_search_ast, parse_search_simple};
use serde_json::json;
pub(super) fn dispatch(op: &str, args: &Value) -> KnResult<Value> {
    let invalid = || KnError::InvalidInput(format!("无效计划参数：{op}"));
    match op {
        "readingPointNames" => {
            let before: Vec<(String, String)> = parse(&args["before"])?;
            let points: Vec<(String, String)> = parse(&args["points"])?;
            to_val(kn_domain::names::reading_point_names(&before, &points))
        }
        "todoDuePlan" | "actualTodoDue" => {
            let input: kn_domain::todo_due::TodoDue = parse(&args["input"])?;
            if op == "todoDuePlan" {
                return to_val(input.plan()?);
            }
            let loads: Vec<kn_domain::todo_due::Load> = parse(&args["loads"])?;
            to_val(input.actual(&loads)?)
        }
        "uniqueLibraryLabel" | "uniqueName" => {
            let desired: String = parse(&args["desired"])?;
            let existing: Vec<String> = parse(&args["existing"])?;
            if op == "uniqueLibraryLabel" {
                if args["directory"] == true {
                    return to_val(kn_domain::names::library_directory(&desired, &existing));
                }
                return to_val(kn_domain::names::library_label(&desired, &existing));
            }
            let limit: Option<usize> = parse(&args["maxLength"])?;
            kn_domain::names::unique_name(&desired, &existing, limit.unwrap_or(usize::MAX))
                .map(Value::String)
                .ok_or_else(|| KnError::InvalidInput("名称长度不足，无法编号".into()))
        }
        "lifecyclePlan" => kn_storage_v48::mobile_lifecycle_plan::plan(
            args["op"].as_str().ok_or_else(invalid)?,
            args,
        ),
        "planTrashPromotion" => kn_storage_v48::plan_promotion_json(args),
        "reviewInterleave" => {
            let first: usize = parse(&args["first"])?;
            let second: usize = parse(&args["second"])?;
            if first.saturating_add(second) > 1_000_000 {
                return Err(invalid());
            }
            to_val(kn_domain::review_queue_order::interleave_mask(
                first, second,
            ))
        }
        "laterTrigger" => {
            let settings = &args["settings"];
            let id = args["id"].as_str().ok_or_else(invalid)?;
            let parent = |k: &str| args["parent"][k].as_str().map(str::to_owned);
            let count = args["laterCount"].as_i64().ok_or_else(invalid)?;
            let (threshold, action) = card_state_plan::later_rule(settings, id, parent);
            let triggered = card_state_plan::later_threshold_reached(threshold, count);
            Ok(json!({"threshold":threshold,"action":action,"triggered":triggered}))
        }
        "parseCardSearch" => to_val(parse_card_search(
            args.get("query").and_then(Value::as_str).unwrap_or(""),
        )),
        "escapeLikeText" => to_val(escape_like_text(
            args.get("value").and_then(Value::as_str).unwrap_or(""),
        )),
        "parseSearchSimple" => to_val(parse_search_simple(
            args.get("query").and_then(Value::as_str).unwrap_or(""),
        )),
        "parseSearchAst" => {
            let query = args.get("query").and_then(Value::as_str).unwrap_or("");
            to_val(parse_search_ast(query))
        }
        _ => Err(invalid()),
    }
}
