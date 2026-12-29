//! 复习间隔随机抖动（fuzz）与稳定伪随机种子计算，逐位对齐桌面 study-fuzz.ts。
use kn_kernel::FuzzBounds;

#[inline]
fn js_round_i64(x: f64) -> i64 {
    (x + 0.5).floor() as i64
}

pub fn fuzz_delta(interval: f64) -> f64 {
    if !interval.is_finite() || interval < 2.5 {
        return 0.0;
    }
    1.0 + 0.15 * (interval.min(7.0) - 2.5).max(0.0)
        + 0.1 * (interval.min(20.0) - 7.0).max(0.0)
        + 0.05 * (interval - 20.0).max(0.0)
}

pub fn fuzz_bounds(interval: f64) -> FuzzBounds {
    let delta = fuzz_delta(interval);
    FuzzBounds {
        lower: js_round_i64(interval - delta),
        upper: js_round_i64(interval + delta),
    }
}

pub fn constrained_fuzz_bounds(interval: f64, minimum: i64, maximum: i64) -> FuzzBounds {
    let min_v = minimum.min(maximum);
    let clamped = interval.max(min_v as f64).min(maximum as f64);
    let mut bounds = fuzz_bounds(clamped);
    bounds.lower = bounds.lower.max(min_v).min(maximum);
    bounds.upper = bounds.upper.max(min_v).min(maximum);
    if bounds.upper == bounds.lower && bounds.upper > 2 && bounds.upper < maximum {
        bounds.upper = bounds.lower + 1;
    }
    bounds
}

pub fn minimum_review_fuzz_interval(interval: f64, previous: i64, maximum: i64) -> i64 {
    let rounded = js_round_i64(interval);
    let bounds = constrained_fuzz_bounds(interval, 1, maximum);
    if rounded > previous {
        return previous + 1;
    }
    if previous <= bounds.upper {
        return previous;
    }
    0
}

/// 按 UTF-16 码元执行 FNV-1a + Mulberry32，与 JS charCodeAt 结果逐位一致。
pub fn stable_random(seed: &str) -> f64 {
    let mut hash: u32 = 2_166_136_261;
    for unit in seed.encode_utf16() {
        hash ^= u32::from(unit);
        hash = hash.wrapping_mul(16_777_619);
    }
    let a = hash.wrapping_add(1_831_565_813);
    let mut t = (a ^ (a >> 15)).wrapping_mul(a | 1);
    t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
    f64::from(t ^ (t >> 14)) / 4_294_967_296.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzz_bounds_match_anki_rules() {
        assert_eq!(fuzz_delta(2.0), 0.0);
        assert_eq!(fuzz_bounds(2.0), FuzzBounds { lower: 2, upper: 2 });
        let b10 = constrained_fuzz_bounds(10.0, 1, 36500);
        assert!(b10.lower < 10 && b10.upper > 10);
    }

    #[test]
    fn stable_random_is_deterministic_in_unit_interval() {
        let a = stable_random("card-中文-1|3|12");
        let b = stable_random("card-中文-1|3|12");
        assert_eq!(a, b);
        assert!((0.0..1.0).contains(&a));
    }
}
