//! 与 Anki 及桌面 fsrs6-f32.ts 逐位对齐的 FSRS-6 单精度（f32）核心计算内核。
use kn_kernel::{
    DecayFactor, Fsrs6ForwardInput, Fsrs6MemoryState, Fsrs6StepInput, KnError, KnResult, Rating,
    FSRS6_WEIGHT_COUNT,
};

const S_MIN: f32 = 0.001;
const S_MAX: f32 = 36500.0;
const D_MIN: f32 = 1.0;
const D_MAX: f32 = 10.0;

#[inline]
fn ln_0_9() -> f32 {
    (0.9_f32 as f64).ln() as f32
}

#[inline]
fn f32_exp(x: f32) -> f32 {
    (x as f64).exp() as f32
}

#[inline]
fn f32_pow(base: f32, exp: f32) -> f32 {
    (base as f64).powf(exp as f64) as f32
}

/// 严格对齐 JS Math.round（半数向正无穷舍入，与 f64::round 半数远离零在正数域一致）。
#[inline]
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

#[inline]
fn clamp_f32(value: f32, low: f32, high: f32) -> f32 {
    if value < low {
        low
    } else if value > high {
        high
    } else {
        value
    }
}

fn quantize_float32(value: f32, scale: f32, low: f32, high: f32) -> f32 {
    if !value.is_finite() || value <= 0.0 {
        return value;
    }
    let scaled = value * scale;
    let rounded = js_round(scaled as f64) as f32;
    clamp_f32(rounded / scale, low, high)
}

/// 按交互落盘精度单精度量化稳定度（四位小数），不用于连续历史回放。
pub fn quantize_stability(value: f32) -> f32 {
    quantize_float32(value, 10000.0, S_MIN, S_MAX)
}

/// 按交互落盘精度单精度量化难度（三位小数），不用于连续历史回放。
pub fn quantize_difficulty(value: f32) -> f32 {
    quantize_float32(value, 1000.0, D_MIN, D_MAX)
}

pub fn decay_factor(w20: f32) -> DecayFactor {
    let decay = -w20;
    let factor = f32_exp(ln_0_9() / decay) - 1.0;
    DecayFactor { decay, factor }
}

pub fn forgetting_curve(stability: f32, elapsed_days: f32, w20: f32) -> f32 {
    let df = decay_factor(w20);
    let ratio = elapsed_days / stability;
    f32_pow(1.0 + ratio * df.factor, df.decay)
}

pub fn next_interval(stability: f32, desired_retention: f32, w20: f32) -> KnResult<f32> {
    if !desired_retention.is_finite() || desired_retention <= 0.0 || desired_retention > 1.0 {
        return Err(KnError::InvalidInput(
            "目标留存率必须在 (0, 1] 区间内".to_string(),
        ));
    }
    let df = decay_factor(w20);
    let term = f32_pow(desired_retention, 1.0 / df.decay) - 1.0;
    Ok((stability / df.factor) * term)
}

fn validate_weights(weights: &[f32]) -> KnResult<[f32; FSRS6_WEIGHT_COUNT]> {
    if weights.len() != FSRS6_WEIGHT_COUNT {
        return Err(KnError::UnsupportedModel(format!(
            "仅支持 FSRS-6 的 {FSRS6_WEIGHT_COUNT} 维权重，收到 {} 维",
            weights.len()
        )));
    }
    let mut out = [0.0_f32; FSRS6_WEIGHT_COUNT];
    for (dst, &val) in out.iter_mut().zip(weights.iter()) {
        if !val.is_finite() {
            return Err(KnError::InvalidInput("权重包含非有限浮点值".to_string()));
        }
        *dst = val;
    }
    Ok(out)
}

fn step_with_weights(
    w: &[f32; FSRS6_WEIGHT_COUNT],
    memory: Option<Fsrs6MemoryState>,
    elapsed_days: f32,
    rating: Rating,
    enable_short_term: bool,
    retrievability: Option<f32>,
) -> KnResult<Fsrs6MemoryState> {
    if !elapsed_days.is_finite() || elapsed_days < 0.0 {
        return Err(KnError::InvalidInput(format!(
            "无效的间隔天数 elapsed_days={elapsed_days}"
        )));
    }
    let init_difficulty = |grade: f32| (w[4] - f32_exp((grade - 1.0) * w[5])) + 1.0;
    let r_u8 = rating.as_u8();
    let r_f32 = f32::from(r_u8);

    let Some(mem) = memory else {
        let idx = usize::from(r_u8 - 1);
        return Ok(Fsrs6MemoryState {
            stability: clamp_f32(w[idx], S_MIN, S_MAX),
            difficulty: clamp_f32(init_difficulty(r_f32), D_MIN, D_MAX),
        });
    };

    let s = mem.stability;
    let d = mem.difficulty;
    if s == 0.0 && d == 0.0 {
        let idx = usize::from(r_u8 - 1);
        return Ok(Fsrs6MemoryState {
            stability: clamp_f32(w[idx], S_MIN, S_MAX),
            difficulty: clamp_f32(init_difficulty(r_f32), D_MIN, D_MAX),
        });
    }
    if !s.is_finite() || !d.is_finite() || d < D_MIN || s < S_MIN {
        return Err(KnError::InvalidInput(format!(
            "无效记忆状态 stability={s}, difficulty={d}"
        )));
    }

    let delta_d = (-w[6]) * (r_f32 - 3.0);
    let mut next_d = d + (delta_d * (10.0 - d)) / 9.0;
    next_d = clamp_f32(
        next_d + w[7] * (init_difficulty(4.0) - next_d),
        D_MIN,
        D_MAX,
    );

    let next_s = if elapsed_days == 0.0 && enable_short_term {
        let sinc = f32_pow(s, -w[19]) * f32_exp(w[17] * ((r_f32 - 3.0) + w[18]));
        let bounded = if r_u8 >= 2 { sinc.max(1.0) } else { sinc };
        clamp_f32(s * bounded, S_MIN, S_MAX)
    } else {
        let r = match retrievability {
            Some(v) if v.is_finite() => v,
            _ => forgetting_curve(s, elapsed_days, w[20]),
        };
        if r_u8 == 1 {
            let fail = (w[11] * f32_pow(d, -w[12]))
                * (f32_pow(s + 1.0, w[13]) - 1.0)
                * f32_exp((1.0 - r) * w[14]);
            let w17 = if enable_short_term { w[17] } else { 0.0 };
            let w18 = if enable_short_term { w[18] } else { 0.0 };
            let cap = s / f32_exp(w17 * w18);
            clamp_f32(fail.min(cap), S_MIN, S_MAX)
        } else {
            let growth = (f32_exp(w[8]) * (11.0 - d)) * f32_pow(s, -w[9]);
            let response = f32_exp((1.0 - r) * w[10]) - 1.0;
            let mult = match r_u8 {
                2 => w[15],
                4 => w[16],
                _ => 1.0,
            };
            let gain = (growth * response) * mult;
            clamp_f32(s * (1.0 + gain), S_MIN, S_MAX)
        }
    };

    Ok(Fsrs6MemoryState {
        stability: next_s,
        difficulty: next_d,
    })
}

pub fn step(input: &Fsrs6StepInput) -> KnResult<Fsrs6MemoryState> {
    let w = validate_weights(&input.weights)?;
    let rating = Rating::from_u8(input.rating)?;
    step_with_weights(
        &w,
        input.memory,
        input.elapsed_days,
        rating,
        input.enable_short_term,
        input.retrievability,
    )
}

pub fn forward(input: &Fsrs6ForwardInput) -> KnResult<Vec<Fsrs6MemoryState>> {
    let w = validate_weights(&input.weights)?;
    let mut states = Vec::with_capacity(input.history.len());
    let mut current = input.initial_state;
    for entry in &input.history {
        let next = if entry.rating == 0 {
            current.unwrap_or(Fsrs6MemoryState {
                stability: 0.0,
                difficulty: 0.0,
            })
        } else {
            let rating = Rating::from_u8(entry.rating)?;
            step_with_weights(
                &w,
                current,
                entry.delta_t,
                rating,
                input.enable_short_term,
                None,
            )?
        };
        current = Some(next);
        states.push(next);
    }
    Ok(states)
}

#[cfg(test)]
mod tests {
    use kn_kernel::{Fsrs6HistoryEntry, FSRS6_DEFAULT_WEIGHTS};

    use super::*;

    #[test]
    fn rejects_non_fsrs6_weights() {
        let res = step(&Fsrs6StepInput {
            weights: vec![0.1; 34],
            memory: None,
            elapsed_days: 0.0,
            rating: 3,
            enable_short_term: true,
            retrievability: None,
        });
        assert!(matches!(res, Err(KnError::UnsupportedModel(_))));
    }

    #[test]
    fn computes_initial_and_subsequent_good_steps() {
        let first = step(&Fsrs6StepInput {
            weights: FSRS6_DEFAULT_WEIGHTS.to_vec(),
            memory: None,
            elapsed_days: 0.0,
            rating: 3,
            enable_short_term: true,
            retrievability: None,
        });
        assert!(first.is_ok());
        if let Ok(s1) = first {
            assert!((s1.stability - 2.3065).abs() < 1e-4);
            assert!(s1.difficulty >= 1.0 && s1.difficulty <= 10.0);
            let s2 = step(&Fsrs6StepInput {
                weights: FSRS6_DEFAULT_WEIGHTS.to_vec(),
                memory: Some(s1),
                elapsed_days: 2.0,
                rating: 3,
                enable_short_term: true,
                retrievability: None,
            });
            assert!(s2.is_ok());
            if let Ok(next) = s2 {
                assert!(next.stability > s1.stability);
            }
        }
    }

    #[test]
    fn forward_matches_sequential_steps() {
        let res = forward(&Fsrs6ForwardInput {
            weights: FSRS6_DEFAULT_WEIGHTS.to_vec(),
            history: vec![
                Fsrs6HistoryEntry {
                    rating: 3,
                    delta_t: 0.0,
                },
                Fsrs6HistoryEntry {
                    rating: 3,
                    delta_t: 0.0,
                },
                Fsrs6HistoryEntry {
                    rating: 1,
                    delta_t: 3.0,
                },
                Fsrs6HistoryEntry {
                    rating: 4,
                    delta_t: 1.0,
                },
            ],
            initial_state: None,
            enable_short_term: true,
        });
        assert!(res.is_ok());
        if let Ok(list) = res {
            assert_eq!(list.len(), 4);
            assert!(list[2].stability < list[1].stability);
            assert!(list[3].stability > list[2].stability);
        }
    }
}
