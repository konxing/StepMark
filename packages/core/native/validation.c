#include "validation.h"

#include <float.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SM_MAX_SAFE_INTEGER INT64_C(9007199254740991)
#define SM_BOOTSTRAP_MAX_ITERATIONS 10000u

static const char *const sm_baseline_names[SM_BASELINE_COUNT] = {
    "last", "median", "mean", "ewma", "incumbent", "math"};

static SmStatus sm_validation_fail(SmError *error, SmStatus status, const char *message) {
  if (error != NULL) {
    error->code = status;
    snprintf(error->message, sizeof(error->message), "%s", message);
  }
  return status;
}

static int sm_compare_doubles(const void *left, const void *right) {
  const double a = *(const double *)left;
  const double b = *(const double *)right;
  return a < b ? -1 : a > b ? 1 : 0;
}

static double sm_ordered_log_loss(int actual, const double probabilities[SM_ORDINAL_LEVELS]) {
  return -log(fmax(probabilities[actual], DBL_EPSILON));
}

static double sm_weighted_kappa(
    const int *actual, const int *predicted, size_t count, size_t category_count) {
  double observed[SM_ORDINAL_LEVELS][SM_ORDINAL_LEVELS] = {{0}};
  double actual_counts[SM_ORDINAL_LEVELS] = {0};
  double predicted_counts[SM_ORDINAL_LEVELS] = {0};
  for (size_t index = 0; index < count; index++) {
    const int a = actual[index];
    const int p = predicted[index];
    observed[a][p] += 1.0;
    actual_counts[a] += 1.0;
    predicted_counts[p] += 1.0;
  }
  double observed_disagreement = 0.0;
  double expected_disagreement = 0.0;
  for (size_t a = 0; a < category_count; a++) {
    for (size_t p = 0; p < category_count; p++) {
      const double normalized = ((double)a - (double)p) / (double)(category_count - 1);
      const double weight = normalized * normalized;
      observed_disagreement += observed[a][p] * weight;
      expected_disagreement +=
          ((actual_counts[a] * predicted_counts[p]) / (double)count) * weight;
    }
  }
  if (expected_disagreement == 0.0) return observed_disagreement == 0.0 ? 1.0 : 0.0;
  return 1.0 - observed_disagreement / expected_disagreement;
}

SmStatus sm_evaluate_ordinal_forecast(
    const SmForecastRow *rows,
    size_t count,
    SmValidationMetrics *result,
    SmError *error) {
  if (error != NULL) {
    error->code = SM_OK;
    error->message[0] = '\0';
  }
  if (result == NULL || count == 0 || rows == NULL) {
    return sm_validation_fail(error, SM_INVALID_ARGUMENT, "empty forecast");
  }
  memset(result, 0, sizeof(*result));
  int actual[SM_HABIT_MAX_OBSERVATIONS];
  int predicted[SM_HABIT_MAX_OBSERVATIONS];
  if (count > SM_HABIT_MAX_OBSERVATIONS) {
    return sm_validation_fail(error, SM_INVALID_ARGUMENT, "too many forecast rows");
  }
  double log_loss = 0.0;
  double squared_error = 0.0;
  double absolute_error = 0.0;
  int maximum_level = 0;
  for (size_t index = 0; index < count; index++) {
    const SmForecastRow *row = &rows[index];
    if (row->actual < 0 || row->actual >= (int)SM_ORDINAL_LEVELS) {
      return sm_validation_fail(error, SM_INVALID_ARGUMENT, "invalid ordinal forecast row");
    }
    double probability_sum = 0.0;
    int prediction = 0;
    double maximum = row->probabilities[0];
    for (size_t level = 0; level < SM_ORDINAL_LEVELS; level++) {
      const double probability = row->probabilities[level];
      if (!isfinite(probability) || probability < 0.0 || probability > 1.0) {
        return sm_validation_fail(error, SM_INVALID_ARGUMENT, "invalid ordinal forecast row");
      }
      probability_sum += probability;
      if (level > 0 && probability > maximum) {
        maximum = probability;
        prediction = (int)level;
      }
    }
    if (fabs(probability_sum - 1.0) > 1e-6) {
      return sm_validation_fail(error, SM_INVALID_ARGUMENT, "invalid ordinal forecast row");
    }
    actual[index] = row->actual;
    predicted[index] = prediction;
    if (row->actual > maximum_level) maximum_level = row->actual;
    if (prediction > maximum_level) maximum_level = prediction;
    log_loss += sm_ordered_log_loss(row->actual, row->probabilities);
    const double difference = (double)(row->actual - prediction);
    absolute_error += fabs(difference);
    squared_error += difference * difference;
  }
  result->ordinal_log_loss = log_loss / (double)count;
  result->mae = absolute_error / (double)count;
  result->rmse = sqrt(squared_error / (double)count);

  int constant = 1;
  for (size_t index = 0; index < count; index++) {
    if (actual[index] != actual[0] || predicted[index] != actual[0]) {
      constant = 0;
      break;
    }
  }
  if (!constant) {
    result->has_weighted_kappa = 1;
    result->weighted_kappa = sm_weighted_kappa(
        actual, predicted, count, (size_t)maximum_level + 1u);
  }
  if (!isfinite(result->ordinal_log_loss) || !isfinite(result->mae) ||
      !isfinite(result->rmse) ||
      (result->has_weighted_kappa && !isfinite(result->weighted_kappa))) {
    return sm_validation_fail(error, SM_RUNTIME_FAILURE, "non-finite validation metrics");
  }
  return SM_OK;
}

static uint32_t sm_seeded_random(uint32_t *state) {
  *state ^= *state << 13;
  *state ^= *state >> 17;
  *state ^= *state << 5;
  return *state;
}

static double sm_quantile(const double *sorted, size_t count, double probability) {
  const double position = (double)(count - 1) * probability;
  const size_t lower = (size_t)floor(position);
  const double fraction = position - (double)lower;
  const size_t upper = lower + 1 < count ? lower + 1 : count - 1;
  return sorted[lower] * (1.0 - fraction) + sorted[upper] * fraction;
}

SmStatus sm_block_bootstrap(
    const double *values,
    size_t count,
    size_t block_length,
    size_t iterations,
    int64_t seed,
    SmBootstrapInterval *result,
    SmError *error) {
  if (error != NULL) {
    error->code = SM_OK;
    error->message[0] = '\0';
  }
  if (result == NULL) {
    return sm_validation_fail(error, SM_INVALID_ARGUMENT, "missing bootstrap result");
  }
  memset(result, 0, sizeof(*result));
  if ((count > 0 && values == NULL) || block_length < 2 ||
      block_length > SIZE_MAX / 4u || iterations < 200 ||
      iterations > SM_BOOTSTRAP_MAX_ITERATIONS || seed < -SM_MAX_SAFE_INTEGER ||
      seed > SM_MAX_SAFE_INTEGER || count > 100000) {
    return sm_validation_fail(error, SM_INVALID_ARGUMENT, "invalid block bootstrap configuration");
  }
  for (size_t index = 0; index < count; index++) {
    if (!isfinite(values[index])) {
      return sm_validation_fail(error, SM_INVALID_ARGUMENT, "invalid block bootstrap configuration");
    }
  }
  if (count < block_length * 4u) return SM_OK;

  uint32_t state = (uint32_t)seed;
  if (state == 0) state = UINT32_C(0x9e3779b9);
  double samples[SM_BOOTSTRAP_MAX_ITERATIONS];
  for (size_t iteration = 0; iteration < iterations; iteration++) {
    double total = 0.0;
    size_t index = 0;
    while (index < count) {
      const double uniform = (double)sm_seeded_random(&state) / 4294967296.0;
      const size_t start = (size_t)floor(uniform * (double)count);
      for (size_t offset = 0; offset < block_length && index < count; offset++, index++) {
        total += values[(start + offset) % count];
      }
    }
    samples[iteration] = total / (double)count;
  }
  qsort(samples, iterations, sizeof(double), sm_compare_doubles);
  result->low = sm_quantile(samples, iterations, 0.025);
  result->high = sm_quantile(samples, iterations, 0.975);
  result->present = 1;
  return SM_OK;
}

int sm_check_identifiability(
    const double *parameters, size_t count, size_t evidence_count) {
  if (evidence_count < 10 || count == 0 || parameters == NULL) return 0;
  for (size_t index = 0; index < count; index++) {
    if (!isfinite(parameters[index]) || parameters[index] <= 0.0 || parameters[index] >= 1.0) {
      return 0;
    }
  }
  return 1;
}

static void sm_set_decision(
    SmPromotionDecision *result, const char *decision, const char *reason) {
  snprintf(result->decision, sizeof(result->decision), "%s", decision);
  snprintf(result->reason, sizeof(result->reason), "%s", reason);
}

void sm_decide_model_promotion(
    const SmValidationMetrics *candidate,
    const int baseline_present[SM_BASELINE_COUNT],
    const SmValidationMetrics baselines[SM_BASELINE_COUNT],
    size_t observation_count,
    size_t distinct_days,
    size_t holdout_count,
    size_t free_parameters,
    int identifiable,
    int stable_parameters,
    SmBootstrapInterval bootstrap_improvement,
    SmPromotionDecision *result) {
  if (result == NULL) return;
  memset(result, 0, sizeof(*result));
  if (candidate == NULL || baseline_present == NULL || baselines == NULL) {
    sm_set_decision(result, "INCONCLUSIVE", "invalid_validation_metrics");
    return;
  }
  if (observation_count < 12 || distinct_days < 8 || holdout_count < 8 ||
      free_parameters > 3 || !identifiable || !stable_parameters) {
    sm_set_decision(result, "INCONCLUSIVE", "insufficient_evidence_or_unstable_parameters");
    return;
  }
  int baseline_count = 0;
  int best = -1;
  int invalid = !isfinite(candidate->ordinal_log_loss);
  for (size_t index = 0; index < SM_BASELINE_COUNT; index++) {
    if (!baseline_present[index]) continue;
    baseline_count++;
    if (!isfinite(baselines[index].ordinal_log_loss)) invalid = 1;
    if (best < 0 || baselines[index].ordinal_log_loss < baselines[best].ordinal_log_loss) {
      best = (int)index;
    }
  }
  if (baseline_count == 0) {
    sm_set_decision(result, "INCONCLUSIVE", "missing_baseline");
    return;
  }
  if (invalid) {
    sm_set_decision(result, "INCONCLUSIVE", "invalid_validation_metrics");
    return;
  }
  if (candidate->ordinal_log_loss >= baselines[best].ordinal_log_loss) {
    char reason[96];
    snprintf(reason, sizeof(reason), "not_better_than_%s", sm_baseline_names[best]);
    sm_set_decision(result, "REJECT", reason);
    return;
  }
  if (!bootstrap_improvement.present || !isfinite(bootstrap_improvement.low) ||
      !isfinite(bootstrap_improvement.high) ||
      bootstrap_improvement.low > bootstrap_improvement.high ||
      bootstrap_improvement.low <= 0.0) {
    sm_set_decision(result, "INCONCLUSIVE", "improvement_interval_not_supported");
    return;
  }
  char reason[96];
  snprintf(
      reason, sizeof(reason), "beats_%s_with_supported_holdout_improvement",
      sm_baseline_names[best]);
  sm_set_decision(result, "ADOPT", reason);
}
