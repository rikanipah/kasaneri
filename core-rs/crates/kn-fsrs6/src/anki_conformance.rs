//! 专项一致性核验：将 kn-fsrs6 单精度内核与上游 Anki 官方 `fsrs` crate（Fsrs6 21 维分支）逐项比对。
use fsrs::{FSRSItem, FSRSReview, MemoryState, ModelVersion, FSRS};
use kn_kernel::{
    Fsrs6ForwardInput, Fsrs6HistoryEntry, Fsrs6MemoryState, Fsrs6StepInput, FSRS6_DEFAULT_WEIGHTS,
};

use crate::{
    constrained_fuzz_bounds, forgetting_curve, forward, fuzz_bounds, fuzz_delta,
    minimum_review_fuzz_interval, next_interval, quantize_difficulty, quantize_stability, step,
};

fn close_f32(a: f32, b: f32, tol: f32, label: &str) {
    let diff = (a - b).abs();
    assert!(
        diff <= tol,
        "{label}: kn-fsrs6={a} vs upstream anki fsrs={b} (diff={diff}, tol={tol})"
    );
}

fn custom_weight_sets() -> Vec<[f32; 21]> {
    vec![
        FSRS6_DEFAULT_WEIGHTS,
        [
            0.35, 1.45, 3.10, 10.5, 5.8, 0.92, 2.75, 0.02, 1.72, 0.21, 0.88, 1.60, 0.09, 0.31,
            1.55, 0.55, 2.05, 0.48, 0.12, 0.08, 0.22,
        ],
        [
            0.15, 0.85, 1.90, 6.20, 7.1, 0.70, 3.40, 0.005, 2.05, 0.12, 0.72, 1.35, 0.05, 0.22,
            1.78, 0.68, 1.65, 0.62, 0.05, 0.04, 0.11,
        ],
    ]
}

#[test]
fn anki_conformance_initial_and_subsequent_states_match_upstream_fsrs_rs() {
    for (w_idx, weights) in custom_weight_sets().into_iter().enumerate() {
        let upstream = FSRS::new(&weights).ok();
        assert!(upstream.is_some());
        if let Some(anki) = upstream {
            assert_eq!(anki.version(), ModelVersion::Fsrs6);

            // 1. 新卡首评（4 档评分）与上游 Anki next_states(None, 0.9, 0) 逐项比对
            let next_new = anki.next_states(None, 0.9, 0).ok();
            assert!(next_new.is_some());
            if let Some(ns) = next_new {
                let cases = [
                    (1u8, ns.again.memory, ns.again.interval),
                    (2u8, ns.hard.memory, ns.hard.interval),
                    (3u8, ns.good.memory, ns.good.interval),
                    (4u8, ns.easy.memory, ns.easy.interval),
                ];
                for (rating, expected_mem, expected_ivl) in cases {
                    let got = step(&Fsrs6StepInput {
                        weights: weights.to_vec(),
                        memory: None,
                        elapsed_days: 0.0,
                        rating,
                        enable_short_term: true,
                        retrievability: None,
                    })
                    .ok();
                    assert!(got.is_some());
                    if let Some(g) = got {
                        close_f32(
                            g.stability,
                            expected_mem.stability,
                            1e-5,
                            &format!("w{w_idx} new r={rating} S"),
                        );
                        close_f32(
                            g.difficulty,
                            expected_mem.difficulty,
                            1e-5,
                            &format!("w{w_idx} new r={rating} D"),
                        );
                        let ivl = next_interval(g.stability, 0.9, weights[20])
                            .ok()
                            .unwrap_or(0.0);
                        close_f32(
                            ivl,
                            expected_ivl,
                            1e-4,
                            &format!("w{w_idx} new r={rating} ivl"),
                        );
                    }
                }
            }

            // 2. 多种已有记忆状态 × 多种间隔（含同日短期 0 天、1 天、5 天、30 天、120 天）× 4 档评分
            let states = [
                (0.5_f32, 7.2_f32),
                (2.3065_f32, 5.1_f32),
                (14.8_f32, 3.6_f32),
                (95.0_f32, 8.9_f32),
            ];
            let deltas = [0u32, 1, 5, 30, 120];
            for (s, d) in states {
                let anki_mem = MemoryState {
                    stability: s,
                    difficulty: d,
                    stability_fast: s,
                };
                for dt in deltas {
                    // 遗忘曲线 R(t, S) 对齐
                    let anki_r = anki.current_retrievability(anki_mem, dt as f32);
                    let our_r = forgetting_curve(s, dt as f32, weights[20]);
                    close_f32(our_r, anki_r, 1e-6, &format!("w{w_idx} R(s={s},dt={dt})"));

                    // 4 档状态转移对齐
                    let next = anki.next_states(Some(anki_mem), 0.9, dt).ok();
                    assert!(next.is_some());
                    if let Some(ns) = next {
                        let cases = [
                            (1u8, ns.again.memory),
                            (2u8, ns.hard.memory),
                            (3u8, ns.good.memory),
                            (4u8, ns.easy.memory),
                        ];
                        for (rating, expected_mem) in cases {
                            let got = step(&Fsrs6StepInput {
                                weights: weights.to_vec(),
                                memory: Some(Fsrs6MemoryState {
                                    stability: s,
                                    difficulty: d,
                                }),
                                elapsed_days: dt as f32,
                                rating,
                                enable_short_term: true,
                                retrievability: None,
                            })
                            .ok();
                            assert!(got.is_some());
                            if let Some(g) = got {
                                close_f32(
                                    g.stability,
                                    expected_mem.stability,
                                    1e-4,
                                    &format!("w{w_idx} step(s={s},d={d},dt={dt},r={rating}) S"),
                                );
                                close_f32(
                                    g.difficulty,
                                    expected_mem.difficulty,
                                    1e-5,
                                    &format!("w{w_idx} step(s={s},d={d},dt={dt},r={rating}) D"),
                                );
                            }
                        }
                    }
                }
            }
        }
    }
}

#[test]
fn anki_conformance_multi_step_history_replay_and_retention_inverses() {
    let weights = FSRS6_DEFAULT_WEIGHTS;
    let upstream = FSRS::new(&weights).ok();
    assert!(upstream.is_some());
    if let Some(anki) = upstream {
        // 20 步混合历史（含首次新卡、同日短期、连续复习、遗忘重学、Easy 跃升、长间隔复习）
        let history_raw: &[(u8, f32)] = &[
            (3, 0.0),
            (3, 0.0),
            (3, 3.0),
            (2, 8.0),
            (3, 15.0),
            (1, 32.0),
            (3, 0.0),
            (3, 2.0),
            (4, 6.0),
            (3, 22.0),
            (3, 55.0),
            (2, 110.0),
            (3, 140.0),
            (1, 200.0),
            (2, 0.0),
            (3, 1.0),
            (3, 4.0),
            (3, 12.0),
            (4, 30.0),
            (3, 90.0),
        ];

        let anki_item = FSRSItem {
            reviews: history_raw
                .iter()
                .map(|&(r, dt)| FSRSReview {
                    rating: u32::from(r),
                    delta_t: dt,
                })
                .collect(),
        };
        let anki_final = anki.memory_state(anki_item, None).ok();
        assert!(anki_final.is_some());

        let our_states = forward(&Fsrs6ForwardInput {
            weights: weights.to_vec(),
            history: history_raw
                .iter()
                .map(|&(rating, delta_t)| Fsrs6HistoryEntry { rating, delta_t })
                .collect(),
            initial_state: None,
            enable_short_term: true,
        })
        .ok();
        assert!(our_states.is_some());

        if let (Some(af), Some(os)) = (anki_final, our_states) {
            let last = os.last().copied();
            assert!(last.is_some());
            if let Some(lf) = last {
                close_f32(
                    lf.stability,
                    af.stability,
                    5e-4,
                    "20-step continuous replay S",
                );
                close_f32(
                    lf.difficulty,
                    af.difficulty,
                    1e-4,
                    "20-step continuous replay D",
                );
            }
        }

        // 目标留存率反演闭环：R(next_interval(S, Rd), S) == Rd 且 R(S, S) == 0.9
        for &s in &[0.5_f32, 2.3065, 12.5, 85.0, 420.0] {
            close_f32(
                forgetting_curve(s, s, weights[20]),
                0.9,
                1e-6,
                "R(S, S) == 0.9",
            );
            for &rd in &[0.70_f32, 0.80, 0.85, 0.90, 0.95, 0.97] {
                let ivl = next_interval(s, rd, weights[20]).ok().unwrap_or(0.0);
                let anki_ivl = anki.next_interval(Some(s), rd, 3);
                close_f32(
                    ivl,
                    anki_ivl,
                    1e-4,
                    &format!("next_interval(s={s},rd={rd})"),
                );
                let r_check = forgetting_curve(s, ivl, weights[20]);
                close_f32(r_check, rd, 1e-5, &format!("R(ivl, s={s}) == {rd}"));
            }
        }

        // 交互量化精度核对（稳定度 4 位小数、难度 3 位小数）
        assert!((quantize_stability(2.30654) - 2.3065).abs() < 1e-6);
        assert!((quantize_difficulty(5.1236) - 5.124).abs() < 1e-6);
    }
}

#[test]
fn anki_conformance_fuzz_piecewise_and_bounds() {
    // 严格对照 Anki rslib/src/scheduler/states/fuzz.rs 分段公式
    let expected_delta = |ivl: f64| -> f64 {
        if ivl < 2.5 {
            0.0
        } else {
            1.0 + 0.15 * (ivl.min(7.0) - 2.5).max(0.0)
                + 0.10 * (ivl.min(20.0) - 7.0).max(0.0)
                + 0.05 * (ivl - 20.0).max(0.0)
        }
    };
    for &ivl in &[
        0.5, 1.0, 2.0, 2.49, 2.5, 3.0, 5.0, 7.0, 10.0, 15.0, 20.0, 30.0, 100.0, 365.0, 3650.0,
    ] {
        let got = fuzz_delta(ivl);
        let exp = expected_delta(ivl);
        assert!(
            (got - exp).abs() < 1e-12,
            "fuzz_delta({ivl}): got={got} exp={exp}"
        );
        let b = fuzz_bounds(ivl);
        assert_eq!(b.lower, ((ivl - exp) + 0.5).floor() as i64);
        assert_eq!(b.upper, ((ivl + exp) + 0.5).floor() as i64);
    }
    // 特殊边界：当 lower==upper && upper>2 && upper<max 时，Anki 强制 upper = lower + 1
    let c = constrained_fuzz_bounds(5.0, 5, 100);
    assert!(c.lower >= 5 && c.upper > 5);
    assert_eq!(minimum_review_fuzz_interval(12.0, 10, 36500), 11);
    assert_eq!(minimum_review_fuzz_interval(10.0, 10, 36500), 10);
}
