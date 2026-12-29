//! 跨端纯业务领域统一门面与 JSON 分发入口（严禁 unsafe）。
use kn_domain::dispersion::{disperse_by_ancestor_path, disperse_by_deck_table};
use kn_domain::due_bounds::prop_due_bounds;
use kn_domain::load_balance::{
    balanced_review_day, default_review_interval_days, BalancedReviewDayInput,
};
use kn_domain::prerequisites::{
    compute_prereq_graph, is_mastered_card, prioritize_prerequisites, ComputePrereqGraphInput,
    MasteryCardInput, PrereqEdge,
};
use kn_domain::quota::{compute_daily_slots, ComputeDailySlotsInput};
use kn_domain::review_steps::{
    hard_first_step_ms, resolve_learning_step, review_draw_interval, step_text_to_ms,
    ResolveLearningStepInput,
};
use kn_domain::study_day::{
    day_start_ms, next_day_start_ms, offset_study_day_start, scheduled_interval_days,
    scheduled_interval_days_batch, study_day_buckets_batch, study_day_index, study_day_interval,
    study_day_offsets_batch, study_history_cutoff_str, valid_study_date,
    ScheduledIntervalBatchItem, ScheduledIntervalState, TzSpec,
};
use kn_domain::study_interval::{
    algorithm_overdue_days, relative_overdue_rate, resolve_reading_read_interval,
    resolve_three_layer_interval, review_state_interval, round_algorithm_days,
    ResolveThreeLayerInput, ReviewIntervalStateInput,
};
use kn_domain::todo_cycle::{
    evaluate_todo, pending_days, retime_todo, todo_origin, validate_todo_cycle, TodoAction,
    TodoCycle, TodoEvaluation, TodoOrigin,
};
use kn_domain::todo_queue::{rank_todo_candidates, RankTodoRequest};
use kn_kernel::{KnError, KnResult};
use kn_sync::{conflict_counts as cc, content_version as cv, package::archive};
use serde::Deserialize;
use serde_json::Value;

pub use kn_domain::{
    dispersion, load_balance, prerequisites, quota, review_steps, search_prefix, search_syntax,
    study_day, study_interval, todo_cycle, todo_queue,
};

#[path = "domain_plans.rs"]
mod plans;

fn parse<T: for<'de> Deserialize<'de>>(val: &Value) -> KnResult<T> {
    serde_json::from_value(val.clone()).map_err(|e| KnError::Serialization(e.to_string()))
}
fn to_val<T: serde::Serialize>(v: T) -> KnResult<Value> {
    serde_json::to_value(v).map_err(|e| KnError::Serialization(e.to_string()))
}

fn i64_arg(args: &Value, key: &str) -> KnResult<i64> {
    args.get(key)
        .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|x| x.trunc() as i64)))
        .ok_or_else(|| KnError::InvalidInput(format!("缺少整数参数 {key}")))
}

fn u32_arg(args: &Value, key: &str) -> KnResult<u32> {
    let v = i64_arg(args, key)?;
    u32::try_from(v).map_err(|_| KnError::InvalidInput(format!("参数 {key} 超界：{v}")))
}

fn opt_tz(args: &Value) -> KnResult<Option<TzSpec>> {
    match args.get("tz") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => Ok(Some(parse(v)?)),
    }
}

/// 统一纯业务领域 JSON 分发入口：PC N-API 与安卓 JNI 共用同一分发契约。
pub fn dispatch_domain_json(op: &str, args: Value) -> KnResult<Value> {
    if let Some(result) = kn_storage_v48::plan_store_plan_op(op, &args, cv::content_version_json) {
        return result;
    }
    if op == "planContentCaptureDirty" {
        return kn_storage_v48::plan_content_capture_dirty(&args, cv::content_version_json);
    }
    match op {
        "planSettingVersions" => kn_storage_v48::plan_setting_batch(&args),
        "parseLanAnnouncement" => kn_sync::network::parse_announcement(&args),
        "peerAddressRecorded" => kn_sync::network::peer_address_recorded(&args),
        "normalizePeers" => kn_sync::network::normalize_peers(&args),
        "judgeTreeConflict" => kn_sync::tree_conflict_json::judge_tree_conflict_json(&args),
        "planTreeExchange"
        | "treeVersionId"
        | "planTreeSelection"
        | "planTreeDeleteLinkage"
        | "planStructureSections" => {
            kn_sync::tree_conflict_json::tree_conflict_exchange_json(op, &args)
        }
        "planSyncEventPage" => kn_sync::stream_page::page(&args),
        "checkSyncPushAck" => kn_sync::stream_page::acknowledgement(&args),
        "indexClearReceiptPage" => kn_sync::history_exchange::index_page(&args),
        "planClearReceiptExchange" => kn_sync::history_exchange::plan(&args),
        "countSyncPending" => cc::pending_counts_json(&args),
        "countSyncConflicts" => cc::summarize_conflicts_json(&args),
        "countSyncContentConflicts" => cc::count_content_conflicts_json(&args),
        "countSyncStructureConflicts" => cc::count_structure_conflicts_json(&args),
        "countSyncScheduleConflicts" => cc::count_schedule_conflicts_json(&args),
        "countSyncSettingsConflicts" => cc::count_settings_conflicts_json(&args),
        "isSyncStructurePending" => cc::is_structure_pending_json(&args),
        "contentVersion" => cv::content_version_json(&args),
        "contentVersionCandidates" => cv::content_version_candidates_json(&args),
        "inspectVersionGraph" => cv::inspect_version_graph_json(&args),
        "planSettingExport" => kn_storage_v48::plan_setting_versions_op("export", &args),
        "planSettingConflicts" => kn_storage_v48::plan_setting_versions_op("conflicts", &args),
        "planSettingResolve" => kn_storage_v48::plan_setting_versions_op("resolve", &args),
        "planArchiveRetention" | "archiveCompareRows" => archive::archive_op(op, &args),
        "planSyncIndex" => kn_storage_v48::plan_sync_index(&args),
        "planSyncOpsStreamMax" => kn_storage_v48::plan_sync_ops_stream_max(&args),
        "planSyncOpsStream" => kn_storage_v48::plan_sync_ops_stream(&args),
        "planSyncCursor" => kn_storage_v48::plan_sync_cursor(&args),
        "readingPointNames" | "todoDuePlan" | "actualTodoDue" | "uniqueLibraryLabel"
        | "uniqueName" | "reviewInterleave" | "laterTrigger" | "lifecyclePlan"
        | "planTrashPromotion" | "parseCardSearch" | "escapeLikeText" | "parseSearchSimple"
        | "parseSearchAst" => plans::dispatch(op, &args),
        "diaryTarget" => {
            let live_id = args.get("liveId").and_then(Value::as_str);
            to_val(kn_storage_v48::card_ops::diary_target(live_id))
        }
        "newCardIds" => {
            let count = u32_arg(&args, "count")?;
            if !(1..=1024).contains(&count) {
                return Err(KnError::InvalidInput("卡片编码批量范围为 1..=1024".into()));
            }
            let diary: bool = parse(&args["diary"])?;
            to_val(
                (0..count)
                    .map(|_| kn_storage_v48::card_ops::new_card_id(diary))
                    .collect::<Vec<_>>(),
            )
        }
        "dayStartMs" => {
            let tz = opt_tz(&args)?;
            to_val(day_start_ms(
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "offsetStudyDayStart" => {
            let tz = opt_tz(&args)?;
            to_val(offset_study_day_start(
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "hour")?,
                i64_arg(&args, "days")?,
                tz.as_ref(),
            )?)
        }
        "nextDayStartMs" => {
            let tz = opt_tz(&args)?;
            to_val(next_day_start_ms(
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "studyDayIndex" => {
            let tz = opt_tz(&args)?;
            to_val(study_day_index(
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "studyDayInterval" => {
            let tz = opt_tz(&args)?;
            to_val(study_day_interval(
                i64_arg(&args, "fromMs")?,
                i64_arg(&args, "toMs")?,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "propDueBounds" => {
            let tz = opt_tz(&args)?;
            let op = args.get("op").and_then(Value::as_str).unwrap_or("=");
            let value = args
                .get("value")
                .and_then(Value::as_f64)
                .ok_or_else(|| KnError::InvalidInput("缺少参数 value".to_string()))?;
            to_val(prop_due_bounds(
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "hour")?,
                op,
                value,
                tz.as_ref(),
            )?)
        }
        "studyDayOffsetsBatch" => {
            let tz = opt_tz(&args)?;
            let offsets: Vec<i64> = parse(
                args.get("offsets")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 offsets".to_string()))?,
            )?;
            to_val(study_day_offsets_batch(
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "hour")?,
                &offsets,
                tz.as_ref(),
            )?)
        }
        "studyDayBucketsBatch" => {
            let tz = opt_tz(&args)?;
            let buckets: Vec<i64> = parse(
                args.get("buckets")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 buckets".to_string()))?,
            )?;
            to_val(study_day_buckets_batch(
                i64_arg(&args, "todayStartMs")?,
                u32_arg(&args, "hour")?,
                &buckets,
                tz.as_ref(),
            )?)
        }
        "validStudyDate" => to_val(valid_study_date(
            args.get("value").and_then(Value::as_str).unwrap_or(""),
        )),
        "studyHistoryCutoff" => {
            let tz = opt_tz(&args)?;
            let day = args.get("value").and_then(Value::as_str).unwrap_or("");
            let hour = i64_arg(&args, "hour").unwrap_or(-1) as i32;
            to_val(study_history_cutoff_str(day, hour, tz.as_ref()))
        }
        "scheduledIntervalDays" => {
            let tz = opt_tz(&args)?;
            let state: ScheduledIntervalState = parse(
                args.get("state")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 state".to_string()))?,
            )?;
            to_val(scheduled_interval_days(
                &state,
                i64_arg(&args, "queueDueAt")?,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "scheduledIntervalDaysBatch" => {
            let tz = opt_tz(&args)?;
            let items: Vec<ScheduledIntervalBatchItem> = parse(
                args.get("items")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 items".to_string()))?,
            )?;
            to_val(scheduled_interval_days_batch(
                &items,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "roundAlgorithmDays" => {
            let ivl = args
                .get("algorithmIntervalDays")
                .and_then(Value::as_f64)
                .unwrap_or(f64::NAN);
            let min_days = args.get("minimumDays").and_then(Value::as_i64).unwrap_or(1);
            let max_days = args.get("maximumDays").and_then(Value::as_i64);
            let allow_zero = args
                .get("allowZeroDays")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            to_val(round_algorithm_days(ivl, min_days, max_days, allow_zero))
        }
        "resolveThreeLayerInterval" => {
            let input: ResolveThreeLayerInput = parse(&args)?;
            to_val(resolve_three_layer_interval(&input)?)
        }
        "algorithmOverdueDays" => {
            let tz = opt_tz(&args)?;
            to_val(algorithm_overdue_days(
                i64_arg(&args, "nowMs")?,
                i64_arg(&args, "algorithmDueAt")?,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "relativeOverdueRate" => {
            let tz = opt_tz(&args)?;
            to_val(relative_overdue_rate(
                i64_arg(&args, "nowMs")?,
                i64_arg(&args, "algorithmDueAt")?,
                i64_arg(&args, "algorithmDays")?,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "reviewStateInterval" => {
            let tz = opt_tz(&args)?;
            let state: ReviewIntervalStateInput = parse(
                args.get("state")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 state".to_string()))?,
            )?;
            let max_days = args.get("maximumDays").and_then(Value::as_f64);
            let last_ms = args.get("lastReviewAtMs").and_then(Value::as_i64);
            to_val(review_state_interval(
                &state,
                i64_arg(&args, "actualDueAtMs")?,
                u32_arg(&args, "hour")?,
                max_days,
                last_ms,
                tz.as_ref(),
            )?)
        }
        "resolveReadingReadInterval" => {
            let tz = opt_tz(&args)?;
            let ivl_ms = args
                .get("algorithmIntervalMs")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            to_val(resolve_reading_read_interval(
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "hour")?,
                ivl_ms,
                tz.as_ref(),
            )?)
        }
        "todoPendingDays" => to_val(pending_days(args.get("value").and_then(Value::as_f64))),
        "todoOrigin" => {
            let read = args
                .get("readingInitialDays")
                .and_then(Value::as_f64)
                .unwrap_or(1.0);
            let later = args
                .get("readingLaterDays")
                .and_then(Value::as_f64)
                .unwrap_or(1.0);
            let sort = args
                .get("newCardSortBaseDays")
                .and_then(Value::as_f64)
                .unwrap_or(1.0);
            let pending = args.get("readingPendingDays").and_then(Value::as_f64);
            let paused = args.get("paused").and_then(Value::as_bool).unwrap_or(false);
            to_val(todo_origin(read, later, sort, pending, paused))
        }
        "validateTodoCycle" => {
            let cycle: TodoCycle = parse(
                args.get("cycle")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 cycle".to_string()))?,
            )?;
            to_val(validate_todo_cycle(&cycle))
        }
        "retimeTodo" => {
            let tz = opt_tz(&args)?;
            let cycle: TodoCycle = parse(
                args.get("cycle")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 cycle".to_string()))?,
            )?;
            let priority = u32_arg(&args, "priority")? as usize;
            to_val(retime_todo(
                &cycle,
                priority,
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "evaluateTodo" => {
            let tz = opt_tz(&args)?;
            let origin: TodoOrigin = parse(
                args.get("origin")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 origin".to_string()))?,
            )?;
            let previous: Option<TodoEvaluation> = match args.get("previous") {
                None | Some(Value::Null) => None,
                Some(v) => Some(parse(v)?),
            };
            let action: TodoAction = parse(
                args.get("action")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 action".to_string()))?,
            )?;
            let priority = u32_arg(&args, "priority")? as usize;
            to_val(evaluate_todo(
                &origin,
                previous.as_ref(),
                action,
                priority,
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "hour")?,
                tz.as_ref(),
            )?)
        }
        "rankTodoCandidates" => {
            let req: RankTodoRequest = parse(&args)?;
            to_val(rank_todo_candidates(&req)?)
        }
        "disperseByAncestorPath" => {
            if let Some(deck_paths_val) = args.get("deckPaths") {
                let deck_paths: Vec<Vec<String>> = parse(deck_paths_val)?;
                let card_decks: Vec<usize> = parse(
                    args.get("cardDecks")
                        .ok_or_else(|| KnError::InvalidInput("缺少参数 cardDecks".to_string()))?,
                )?;
                to_val(disperse_by_deck_table(&deck_paths, &card_decks))
            } else {
                let paths: Vec<Vec<String>> = parse(
                    args.get("paths")
                        .ok_or_else(|| KnError::InvalidInput("缺少参数 paths".to_string()))?,
                )?;
                to_val(disperse_by_ancestor_path(&paths))
            }
        }
        "balancedReviewDay" => {
            let input: BalancedReviewDayInput = parse(&args)?;
            to_val(balanced_review_day(&input)?)
        }
        "defaultReviewIntervalDays" => {
            let node_id = args.get("nodeId").and_then(Value::as_str).unwrap_or("");
            let raw = args.get("raw").and_then(Value::as_f64).unwrap_or(1.0);
            let minimum = i64_arg(&args, "minimum")?;
            let maximum = i64_arg(&args, "maximum")?;
            let reps = i64_arg(&args, "reps")?;
            let enable_fuzz = args
                .get("enableFuzz")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            to_val(default_review_interval_days(
                node_id,
                raw,
                minimum,
                maximum,
                reps,
                enable_fuzz,
            ))
        }
        "computeDailySlots" => {
            let input: ComputeDailySlotsInput = parse(&args)?;
            to_val(compute_daily_slots(&input)?)
        }
        "stepTextToMs" => {
            let step = args.get("step").and_then(Value::as_str).unwrap_or("");
            to_val(step_text_to_ms(step))
        }
        "hardFirstStepMs" => {
            let steps: Vec<String> = parse(
                args.get("steps")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 steps".to_string()))?,
            )?;
            to_val(hard_first_step_ms(&steps))
        }
        "resolveLearningStep" => {
            let input: ResolveLearningStepInput = parse(&args)?;
            to_val(resolve_learning_step(&input)?)
        }
        "reviewDrawInterval" => {
            let days = args.get("days").and_then(Value::as_f64).unwrap_or(1.0);
            let stability = args.get("stability").and_then(Value::as_f64).unwrap_or(0.0);
            let w20 = args.get("w20").and_then(Value::as_f64).unwrap_or(0.0);
            let retention = args
                .get("desiredRetention")
                .and_then(Value::as_f64)
                .unwrap_or(0.9);
            let minimum = i64_arg(&args, "minimum")?;
            let maximum = i64_arg(&args, "maximum")?;
            to_val(review_draw_interval(
                days, stability, w20, retention, minimum, maximum,
            ))
        }
        "isMasteredCard" => {
            let tz = opt_tz(&args)?;
            let card: MasteryCardInput = parse(
                args.get("card")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 card".to_string()))?,
            )?;
            to_val(is_mastered_card(
                &card,
                i64_arg(&args, "nowMs")?,
                u32_arg(&args, "dayStartHour")?,
                tz.as_ref(),
            )?)
        }
        "computePrereqGraph" => {
            let input: ComputePrereqGraphInput = parse(&args)?;
            to_val(compute_prereq_graph(&input)?)
        }
        "prioritizePrerequisites" => {
            let ids: Vec<String> = parse(
                args.get("ids")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 ids".to_string()))?,
            )?;
            let edges: Vec<PrereqEdge> = parse(
                args.get("edges")
                    .ok_or_else(|| KnError::InvalidInput("缺少参数 edges".to_string()))?,
            )?;
            to_val(prioritize_prerequisites(&ids, &edges))
        }
        other => Err(KnError::InvalidInput(format!("未知纯领域操作：{other}"))),
    }
}
