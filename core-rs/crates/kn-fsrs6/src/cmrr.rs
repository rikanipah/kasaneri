//! 推荐最低留存率（CMRR）网格模拟，与桌面 optimizer.ts 逐项对齐。
use kn_kernel::{CmrrCurvePoint, CmrrOptions, CmrrResult, FSRS6_DEFAULT_WEIGHTS};

#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

pub fn compute_minimum_recommended_retention(
    weights: Option<&[f64]>,
    options: CmrrOptions,
) -> CmrrResult {
    let defaults: Vec<f64> = FSRS6_DEFAULT_WEIGHTS
        .iter()
        .map(|&v| f64::from(v))
        .collect();
    let w: &[f64] = match weights {
        Some(slice) if slice.len() >= 17 => slice,
        _ => &defaults,
    };

    let max_ivl = options.maximum_interval.unwrap_or(36500).max(30) as f64;
    let horizon = options.horizon_days.unwrap_or(365).clamp(90, 1825) as f64;
    let w20 = w.get(20).copied().unwrap_or(0.1542);
    let decay = -w20;
    let factor = 0.9_f64.powf(1.0 / decay) - 1.0;
    let s0_good = w.get(2).copied().unwrap_or(2.3).max(0.1);
    let d0_good =
        (w.get(4).copied().unwrap_or(6.4) - (w.get(5).copied().unwrap_or(0.8) * 2.0).exp() + 1.0)
            .clamp(1.0, 10.0);

    let w6 = w.get(6).copied().unwrap_or(3.0);
    let w8 = w.get(8).copied().unwrap_or(1.87);
    let w9 = w.get(9).copied().unwrap_or(0.16);
    let w10 = w.get(10).copied().unwrap_or(0.79);
    let w11 = w.get(11).copied().unwrap_or(1.48);
    let w12 = w.get(12).copied().unwrap_or(0.06);
    let w13 = w.get(13).copied().unwrap_or(0.26);
    let w14 = w.get(14).copied().unwrap_or(1.65);

    let next_interval = |s: f64, target_r: f64| -> f64 {
        let ivl = (s / factor) * (target_r.powf(1.0 / decay) - 1.0);
        js_round(ivl).max(1.0).min(max_ivl)
    };
    let next_recall_s = |s: f64, d: f64, r: f64| -> f64 {
        let inc = w8.exp() * (11.0 - d) * s.max(0.1).powf(-w9) * ((w10 * (1.0 - r)).exp() - 1.0);
        (s * (inc + 1.0)).max(0.1)
    };
    let next_forget_s = |s: f64, d: f64, r: f64| -> f64 {
        (w11 * d.powf(-w12) * ((s.max(0.1) + 1.0).powf(w13) - 1.0) * (w14 * (1.0 - r)).exp())
            .max(0.1)
    };

    let mut curve = Vec::with_capacity(28);
    let mut best_r = 0.85_f64;
    let mut best_workload = f64::INFINITY;

    for pct in 70..=97 {
        let target_r = f64::from(pct) / 100.0;
        let mut s = s0_good;
        let mut d = d0_good;
        let mut day = 0.0;
        let mut reviews = 1.0;
        let mut memorized_days = 0.0;
        while day < horizon {
            let ivl = next_interval(s, target_r);
            let step_days = ivl.min(horizon - day);
            memorized_days += step_days * ((1.0 + target_r) / 2.0);
            day += step_days;
            if day >= horizon {
                break;
            }
            let lapse_prob = 1.0 - target_r;
            let s_recall = next_recall_s(s, d, target_r);
            let s_forget = next_forget_s(s, d, target_r);
            s = target_r * s_recall + lapse_prob * s_forget;
            d = (d + lapse_prob * w6 * 0.35).clamp(1.0, 10.0);
            reviews += 1.0 + lapse_prob;
        }
        let avg_memorized = (memorized_days / horizon).max(0.01);
        let workload_index = js_round((reviews / avg_memorized) * 10000.0) / 10000.0;
        curve.push(CmrrCurvePoint {
            retention: target_r,
            workload_index,
        });
        if workload_index < best_workload {
            best_workload = workload_index;
            best_r = target_r;
        }
    }

    CmrrResult {
        recommended_retention: best_r,
        min_workload_index: best_workload,
        curve,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cmrr_produces_28_points_and_valid_optimum() {
        let res = compute_minimum_recommended_retention(None, CmrrOptions::default());
        assert_eq!(res.curve.len(), 28);
        assert!((0.70..=0.97).contains(&res.recommended_retention));
        assert!(res.min_workload_index > 0.0 && res.min_workload_index.is_finite());
    }
}
