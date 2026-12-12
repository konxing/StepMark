use crate::rng::XorShift32;

pub const DAY_MS: i64 = 86_400_000;
pub const LEVELS: usize = 5;
pub const EPSILON: f64 = f64::EPSILON;

pub fn sigmoid(value: f64) -> f64 {
    if value >= 0.0 {
        1.0 / (1.0 + (-value).exp())
    } else {
        let exp = value.exp();
        exp / (1.0 + exp)
    }
}

pub fn graded_response_probability(
    level: usize,
    theta: f64,
    discrimination: f64,
    thresholds: &[f64; 4],
) -> Result<f64, String> {
    if level >= LEVELS || !theta.is_finite() || !discrimination.is_finite() || discrimination <= 0.0
    {
        return Err("invalid GRM input".to_string());
    }
    for (index, threshold) in thresholds.iter().enumerate() {
        if !threshold.is_finite() || (index > 0 && *threshold <= thresholds[index - 1]) {
            return Err("GRM thresholds must be finite and strictly increasing".to_string());
        }
    }
    let above = if level == 0 {
        1.0
    } else {
        sigmoid(discrimination * (theta - thresholds[level - 1]))
    };
    if level == thresholds.len() {
        return Ok(above);
    }
    let high = thresholds[level];
    let difference = above - sigmoid(discrimination * (theta - high));
    if difference >= EPSILON.sqrt() * above {
        return Ok(difference);
    }
    // Use the factored difference only near cancellation, as in ordinal.ts.
    let below = sigmoid(discrimination * (high - theta));
    if level == 0 {
        return Ok(below);
    }
    Ok(above * below * -(discrimination * (thresholds[level - 1] - high)).exp_m1())
}

pub fn probabilities_from_mean(
    mean: f64,
    discrimination: f64,
    thresholds: &[f64; 4],
) -> Result<[f64; LEVELS], String> {
    let mut raw = [0.0_f64; LEVELS];
    for (level, slot) in raw.iter_mut().enumerate() {
        *slot = graded_response_probability(level, mean, discrimination, thresholds)?;
    }
    normalize(&raw)
}

pub fn normalize(values: &[f64; LEVELS]) -> Result<[f64; LEVELS], String> {
    let total: f64 = values.iter().sum();
    if !total.is_finite() || total <= 0.0 {
        return Err("invalid distribution mass".to_string());
    }
    let mut out = [0.0_f64; LEVELS];
    for (slot, value) in out.iter_mut().zip(values.iter()) {
        *slot = value / total;
    }
    Ok(out)
}

fn validate_ordinal_forecast(actual: usize, probabilities: &[f64]) -> Result<(), String> {
    if actual >= probabilities.len() {
        return Err("invalid observed ordinal level".to_string());
    }
    if probabilities.len() < 2
        || (probabilities.iter().sum::<f64>() - 1.0).abs() > 1e-6
        || probabilities
            .iter()
            .any(|value| !value.is_finite() || *value < 0.0 || *value > 1.0)
    {
        return Err("invalid ordinal probabilities".to_string());
    }
    Ok(())
}

pub fn ordered_log_loss(actual: usize, probabilities: &[f64]) -> Result<f64, String> {
    validate_ordinal_forecast(actual, probabilities)?;
    let probability = probabilities[actual];
    Ok(-probability.max(EPSILON).ln())
}

/// Ranked probability score for ordered categories (un-normalized sum form).
pub fn ranked_probability_score(actual: usize, probabilities: &[f64]) -> Result<f64, String> {
    validate_ordinal_forecast(actual, probabilities)?;
    let mut cumulative_prediction = 0.0;
    let mut total = 0.0;
    for (level, probability) in probabilities.iter().take(probabilities.len() - 1).enumerate() {
        cumulative_prediction += probability;
        let cumulative_actual = if actual <= level { 1.0 } else { 0.0 };
        total += (cumulative_prediction - cumulative_actual).powi(2);
    }
    Ok(total)
}

pub fn mean(values: &[f64]) -> f64 {
    if values.is_empty() {
        return f64::NAN;
    }
    values.iter().sum::<f64>() / values.len() as f64
}

pub fn median(values: &[f64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let middle = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        Some(sorted[middle])
    } else {
        Some((sorted[middle - 1] + sorted[middle]) / 2.0)
    }
}

pub fn log_sum_exp(values: &[f64]) -> f64 {
    let maximum = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    if !maximum.is_finite() {
        return maximum;
    }
    maximum + values.iter().map(|value| (value - maximum).exp()).sum::<f64>().ln()
}

pub fn quantile(sorted: &[f64], probability: f64) -> f64 {
    if sorted.is_empty() {
        return f64::NAN;
    }
    let position = (sorted.len() - 1) as f64 * probability;
    let lower = position.floor() as usize;
    let fraction = position - lower as f64;
    sorted[lower] * (1.0 - fraction)
        + sorted[(lower + 1).min(sorted.len() - 1)] * fraction
}

pub fn block_bootstrap(
    values: &[f64],
    block_length: usize,
    iterations: usize,
    seed: i64,
) -> Option<(f64, f64)> {
    if block_length < 2
        || !(200..=10_000).contains(&iterations)
        || values.len() > 100_000
        || values.len() < block_length * 4
        || values.iter().any(|value| !value.is_finite())
    {
        return None;
    }
    let mut rng = XorShift32::new(seed);
    let mut samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let mut total = 0.0;
        let mut index = 0;
        while index < values.len() {
            let start = rng.next_index(values.len());
            for offset in 0..block_length {
                if index >= values.len() {
                    break;
                }
                total += values[(start + offset) % values.len()];
                index += 1;
            }
        }
        samples.push(total / values.len() as f64);
    }
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    Some((quantile(&samples, 0.025), quantile(&samples, 0.975)))
}

pub fn cluster_bootstrap(
    values: &[(String, f64)],
    iterations: usize,
    seed: i64,
) -> Option<(f64, f64)> {
    if !(200..=10_000).contains(&iterations) || values.len() > 10_000 {
        return None;
    }
    let mut order: Vec<String> = Vec::new();
    let mut grouped: Vec<Vec<f64>> = Vec::new();
    for (cluster, value) in values {
        if cluster.is_empty() || !value.is_finite() {
            return None;
        }
        match order.iter().position(|known| known == cluster) {
            Some(index) => grouped[index].push(*value),
            None => {
                order.push(cluster.clone());
                grouped.push(vec![*value]);
            }
        }
    }
    if grouped.len() < 5 {
        return None;
    }
    let means: Vec<f64> = grouped.iter().map(|cluster| mean(cluster)).collect();
    let mut rng = XorShift32::new(seed);
    let mut samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let mut total = 0.0;
        for _ in 0..means.len() {
            total += means[rng.next_index(means.len())];
        }
        samples.push(total / means.len() as f64);
    }
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    Some((quantile(&samples, 0.025), quantile(&samples, 0.975)))
}

#[derive(Debug, Clone, Copy)]
pub struct LatentState {
    pub mean: f64,
    pub variance: f64,
    pub last_observation_at_ms: Option<i64>,
    pub state_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy)]
pub struct StateParameters {
    pub q: f64,
    pub discrimination: f64,
    pub thresholds: [f64; 4],
    pub calibrated: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct UpdateResult {
    pub state: LatentState,
    pub calibrated: bool,
}

impl StateParameters {
    pub fn validate(&self) -> Result<(), String> {
        if !self.q.is_finite() || self.q < 0.0 {
            return Err("invalid process variance q".to_string());
        }
        if !self.discrimination.is_finite() || self.discrimination <= 0.0 {
            return Err("invalid discrimination".to_string());
        }
        if self.thresholds.iter().any(|value| !value.is_finite())
            || self.thresholds[1] <= self.thresholds[0]
            || self.thresholds[2] <= self.thresholds[1]
            || self.thresholds[3] <= self.thresholds[2]
        {
            return Err("invalid thresholds".to_string());
        }
        Ok(())
    }
}

pub fn update_latent_state(
    state: &LatentState,
    parameters: &StateParameters,
    observation: Option<(i64, usize)>,
    now_ms: i64,
) -> Result<UpdateResult, String> {
    if !state.mean.is_finite() || !state.variance.is_finite() || state.variance < 0.0 {
        return Err("invalid latent state".to_string());
    }
    if now_ms < 0 {
        return Err("invalid update time".to_string());
    }
    parameters.validate()?;
    if let Some((at_ms, level)) = observation {
        if at_ms < 0 || level >= LEVELS || at_ms > now_ms {
            return Err("invalid ability observation".to_string());
        }
    }
    let observed = observation.filter(|_| parameters.calibrated);
    let update_at_ms = observed.map_or(now_ms, |(at_ms, _)| at_ms);
    let elapsed_days = match state.state_at_ms {
        None => 0.0,
        Some(last) if update_at_ms < last => {
            return Err("state updates must follow evidence chronology".to_string());
        }
        Some(last) => (update_at_ms - last) as f64 / DAY_MS as f64,
    };
    let predicted_variance = state.variance + parameters.q * elapsed_days;
    let Some((at_ms, level)) = observed else {
        return Ok(UpdateResult {
            state: LatentState {
                mean: state.mean,
                variance: predicted_variance,
                last_observation_at_ms: state.last_observation_at_ms,
                state_at_ms: state.state_at_ms.map(|_| now_ms),
            },
            calibrated: false,
        });
    };
    let sd = predicted_variance.max(0.0025).sqrt();
    let grid: Vec<f64> = (0..81)
        .map(|index| -4.0 + (8.0 * index as f64) / 80.0)
        .collect();
    let log_prior: Vec<f64> = grid
        .iter()
        .map(|value| -0.5 * ((value - state.mean) / sd).powi(2))
        .collect();
    let log_like: Vec<f64> = grid
        .iter()
        .map(|value| {
            graded_response_probability(
                level,
                *value,
                parameters.discrimination,
                &parameters.thresholds,
            )
            .map(|probability| probability.max(1e-300).ln())
            .unwrap_or(f64::NEG_INFINITY)
        })
        .collect();
    let normalizer = log_sum_exp(&log_prior);
    let log_weights: Vec<f64> = log_prior
        .iter()
        .zip(log_like.iter())
        .map(|(prior, like)| prior + like - normalizer)
        .collect();
    let posterior_normalizer = log_sum_exp(&log_weights);
    let weights: Vec<f64> = log_weights
        .iter()
        .map(|value| (value - posterior_normalizer).exp())
        .collect();
    let posterior_mean: f64 = grid
        .iter()
        .zip(weights.iter())
        .map(|(value, weight)| value * weight)
        .sum();
    let posterior_variance: f64 = grid
        .iter()
        .zip(weights.iter())
        .map(|(value, weight)| weight * (value - posterior_mean).powi(2))
        .sum();
    Ok(UpdateResult {
        state: LatentState {
            mean: posterior_mean,
            variance: posterior_variance + parameters.q * ((now_ms - at_ms) as f64 / DAY_MS as f64),
            last_observation_at_ms: Some(at_ms),
            state_at_ms: Some(now_ms),
        },
        calibrated: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grm_tail_symmetry_and_narrow_categories() {
        let thresholds = [-1.5, -0.5, 0.5, 1.5];
        for level in 0..LEVELS {
            let left = graded_response_probability(level, 40.0, 1.0, &thresholds).unwrap();
            let right = graded_response_probability(4 - level, -40.0, 1.0, &thresholds).unwrap();
            assert!(left > 0.0 && (left / right - 1.0).abs() < 1e-12);
        }
        let p = graded_response_probability(1, 0.0, 1.0, &[0.0, 1e-18, 0.5, 1.5]).unwrap();
        assert!((p / 2.5e-19 - 1.0).abs() < 1e-12);
    }

    #[test]
    fn grm_probabilities_sum_to_one_and_are_monotone_in_theta() {
        let thresholds = [-1.5, -0.5, 0.5, 1.5];
        for theta in [-3.0, -1.0, 0.0, 1.0, 3.0] {
            let probabilities = probabilities_from_mean(theta, 1.2, &thresholds).unwrap();
            let total: f64 = probabilities.iter().sum();
            assert!((total - 1.0).abs() < 1e-12);
        }
        let low = probabilities_from_mean(-2.0, 1.2, &thresholds).unwrap();
        let high = probabilities_from_mean(2.0, 1.2, &thresholds).unwrap();
        assert!(low[0] > high[0]);
        assert!(high[4] > low[4]);
    }

    #[test]
    fn block_bootstrap_is_deterministic_for_a_seed() {
        let values = [1.0, -0.5, 0.25, 0.75, -0.1, 0.4, 0.3, 0.2, 0.1, 0.0, 0.5, -0.2];
        let first = block_bootstrap(&values, 3, 500, 20261130);
        let second = block_bootstrap(&values, 3, 500, 20261130);
        assert_eq!(first, second);
        let (low, high) = first.unwrap();
        assert!(low <= high);
    }

    #[test]
    fn latent_updates_keep_prediction_and_observation_times_separate() {
        let parameters = StateParameters {
            q: 0.02,
            discrimination: 1.2,
            thresholds: [-1.5, -0.5, 0.5, 1.5],
            calibrated: true,
        };
        let state = LatentState {
            mean: 0.0,
            variance: 1.0,
            last_observation_at_ms: None,
            state_at_ms: None,
        };
        let update = update_latent_state(&state, &parameters, Some((0, 4)), 0).unwrap();
        assert!(update.state.mean > 0.0);
        assert!(update.state.variance < 1.0);
        assert!(update.calibrated);
        let direct = update_latent_state(&update.state, &parameters, None, 20 * DAY_MS)
            .unwrap()
            .state;
        let mut stepped = update.state;
        for day in [5, 10, 15, 20] {
            stepped = update_latent_state(&stepped, &parameters, None, day * DAY_MS)
                .unwrap()
                .state;
        }
        assert_eq!(stepped.mean, update.state.mean);
        assert!((stepped.variance - direct.variance).abs() < 1e-12);
        assert_eq!(stepped.last_observation_at_ms, Some(0));
        assert_eq!(stepped.state_at_ms, Some(20 * DAY_MS));
        let late = update_latent_state(&state, &parameters, Some((0, 4)), 20 * DAY_MS)
            .unwrap()
            .state;
        assert_eq!(late.variance, direct.variance);
    }

    #[test]
    fn ranked_probability_score_rewards_confident_correct_predictions() {
        let partial = [0.0, 0.0, 0.01, 0.0, 0.0];
        assert!(ranked_probability_score(2, &partial).is_err());
        assert!(ordered_log_loss(2, &partial).is_err());
        let confident = ranked_probability_score(4, &[0.0, 0.0, 0.0, 0.0, 1.0]).unwrap();
        let wrong = ranked_probability_score(4, &[1.0, 0.0, 0.0, 0.0, 0.0]).unwrap();
        assert!(confident < wrong);
    }
}
