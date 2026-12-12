#include "fit_batch.h"

#include <float.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SM_DAY_MS 86400000.0
#define SM_DAY_MS_INTEGER INT64_C(86400000)
#define SM_MAX_DATE_MS INT64_C(8640000000000000)

typedef struct {
  double mean;
  double variance;
  int has_last;
  double last_at_ms;
} SmBatchState;

typedef struct {
  double state_grid[SM_STATE_GRID];
  double grm_log_likelihood[SM_ORDINAL_LEVELS][SM_STATE_GRID];
} SmBatchShape;

static SmStatus sm_batch_fail(SmError *error, SmStatus status, const char *message) {
  if (error != NULL) {
    error->code = status;
    snprintf(error->message, sizeof(error->message), "%s", message);
  }
  return status;
}

static double sm_batch_rate(const SmHabitParameters *parameters, int key) {
  return key == 0 ? parameters->alpha : key == 1 ? parameters->beta : parameters->rho;
}

static void sm_batch_set_rate(SmHabitParameters *parameters, int key, double value) {
  if (key == 0) parameters->alpha = value;
  else if (key == 1) parameters->beta = value;
  else parameters->rho = value;
}

static SmHabitTransition sm_batch_transition(int key) {
  return key == 0 ? SM_TRANSITION_REINFORCEMENT
                  : key == 1 ? SM_TRANSITION_DECLINE : SM_TRANSITION_RECOVERY;
}

static int64_t sm_batch_day(int64_t at_ms) { return at_ms / SM_DAY_MS_INTEGER; }

static int sm_batch_compare_observations(const void *left, const void *right) {
  const SmHabitObservation *a = (const SmHabitObservation *)left;
  const SmHabitObservation *b = (const SmHabitObservation *)right;
  return a->at_ms < b->at_ms ? -1 : a->at_ms > b->at_ms ? 1 : 0;
}

static int sm_batch_compare_doubles(const void *left, const void *right) {
  const double a = *(const double *)left;
  const double b = *(const double *)right;
  return a < b ? -1 : a > b ? 1 : 0;
}

static int sm_batch_fit_has_key(const SmHabitFitResult *fit, int key) {
  for (size_t index = 0; index < fit->fitted_key_count; index++) {
    if (fit->fitted_keys[index] == key) return 1;
  }
  return 0;
}

static size_t sm_batch_distinct_days(
    const SmHabitObservation *rows, size_t count) {
  size_t days = 0;
  for (size_t index = 0; index < count; index++) {
    if (index == 0 || sm_batch_day(rows[index].at_ms) != sm_batch_day(rows[index - 1].at_ms)) {
      days++;
    }
  }
  return days;
}

static void sm_batch_set_window(
    SmPersonalWindow *window,
    const SmHabitObservation *train,
    size_t train_count,
    const SmHabitObservation *test,
    size_t test_count) {
  if (train_count > 0) {
    window->has_train_from = 1;
    window->train_from = train[0].at_ms;
    window->has_train_through = 1;
    window->train_through = train[train_count - 1].at_ms;
  }
  if (test_count > 0) {
    window->has_test_from = 1;
    window->test_from = test[0].at_ms;
    window->has_test_through = 1;
    window->test_through = test[test_count - 1].at_ms;
  }
}

static double sm_batch_decimal_2(double value) {
  _Static_assert(LDBL_MANT_DIG >= 60, "exact toFixed equivalence requires 60-bit long double");
  const int negative = value < 0.0;
  const long double magnitude = negative ? -(long double)value : (long double)value;
  const long double scaled = magnitude * 100.0L;
  const int64_t lower = (int64_t)floorl(scaled);
  const long double fraction = scaled - (long double)lower;
  const int64_t rounded = lower + (fraction >= 0.5L ? 1 : 0);
  const double result = (double)rounded / 100.0;
  return negative ? -result : result;
}

static void sm_batch_training_summary(
    const SmHabitObservation *train,
    size_t train_count,
    const SmHabitFitResult *fit,
    const SmHabitParameters *incumbent,
    SmTrainingSummary *summary) {
  summary->observation_days = fit->distinct_days;
  for (size_t index = 0; index < train_count; index++) {
    summary->rating_counts[train[index].level]++;
  }
  for (size_t rate_index = 0; rate_index < fit->fitted_key_count; rate_index++) {
    const int key = fit->fitted_keys[rate_index];
    SmTrainingRateSummary *rate = &summary->rates[rate_index];
    rate->key = key;
    rate->transition = sm_batch_transition(key);
    rate->current = sm_batch_rate(incumbent, key);
    rate->math = sm_batch_rate(&fit->parameters, key);
    double changes[SM_HABIT_MAX_OBSERVATIONS];
    int64_t seen_days[SM_HABIT_MAX_OBSERVATIONS];
    size_t change_count = 0;
    size_t seen_count = 0;
    const SmHabitObservation *next_day_rating = NULL;
    for (size_t cursor = train_count; cursor > 0; cursor--) {
      const size_t index = cursor - 1;
      const SmHabitObservation *row = &train[index];
      const int64_t day = sm_batch_day(row->at_ms);
      if (index + 1 < train_count &&
          sm_batch_day(train[index + 1].at_ms) > day) {
        next_day_rating = &train[index + 1];
      }
      if (next_day_rating == NULL || row->transition != rate->transition) continue;
      int seen = 0;
      for (size_t previous = 0; previous < seen_count; previous++) {
        if (seen_days[previous] == day) {
          seen = 1;
          break;
        }
      }
      if (!seen) {
        seen_days[seen_count++] = day;
        changes[change_count++] =
            (double)(next_day_rating->level - row->level);
      }
    }
    rate->comparable_next_ratings = change_count;
    if (change_count > 0) {
      double total = 0.0;
      for (size_t index = 0; index < change_count; index++) total += changes[index];
      rate->has_mean_next_change = 1;
      rate->mean_next_change = sm_batch_decimal_2(total / (double)change_count);
    }
  }
  summary->rate_count = fit->fitted_key_count;
}

static double sm_batch_sigmoid(double value) {
  if (!isfinite(value)) return NAN;
  if (value >= 0.0) {
    const double exponential = exp(-value);
    return 1.0 / (1.0 + exponential);
  }
  const double exponential = exp(value);
  return exponential / (1.0 + exponential);
}

static double sm_batch_grm_probability(
    int level, double theta, const SmHabitParameters *parameters) {
  double cumulative[4];
  for (size_t index = 0; index < 4; index++) {
    cumulative[index] =
        sm_batch_sigmoid(parameters->discrimination * (theta - parameters->thresholds[index]));
  }
  if (level == 0) return 1.0 - cumulative[0];
  if (level == 4) return cumulative[3];
  return cumulative[level - 1] - cumulative[level];
}

static SmStatus sm_batch_prepare_shape(
    SmBatchShape *shape, const SmHabitParameters *parameters, SmError *error) {
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    shape->state_grid[index] = parameters->h_min +
        ((parameters->h_max - parameters->h_min) * (double)index) /
            (double)(SM_STATE_GRID - 1);
  }
  const double center = (parameters->h_min + parameters->h_max) / 2.0;
  for (int level = 0; level < (int)SM_ORDINAL_LEVELS; level++) {
    for (size_t index = 0; index < SM_STATE_GRID; index++) {
      const double probability = sm_batch_grm_probability(
          level, shape->state_grid[index] - center, parameters);
      if (!isfinite(probability)) {
        return sm_batch_fail(error, SM_INVALID_ARGUMENT, "invalid sigmoid input");
      }
      shape->grm_log_likelihood[level][index] = log(fmax(probability, 1e-300));
    }
  }
  return SM_OK;
}

static double sm_batch_log_sum_exp(const double *values, size_t count) {
  double maximum = values[0];
  for (size_t index = 1; index < count; index++) {
    if (isnan(values[index])) return NAN;
    if (values[index] > maximum) maximum = values[index];
  }
  if (!isfinite(maximum)) return maximum;
  double sum = 0.0;
  for (size_t index = 0; index < count; index++) sum += exp(values[index] - maximum);
  return maximum + log(sum);
}

static double sm_batch_step(
    SmBatchState *state,
    const SmHabitParameters *parameters,
    const SmBatchShape *shape,
    int has_level,
    int level,
    SmHabitTransition transition,
    int64_t at_ms) {
  const double now_ms = (double)at_ms;
  const double raw_elapsed = state->has_last ? (now_ms - state->last_at_ms) / SM_DAY_MS : 0.0;
  const double elapsed_days = state->has_last ? fmax(0.0, raw_elapsed) : 0.0;
  double mean = state->mean;
  if (transition == SM_TRANSITION_REINFORCEMENT) {
    mean += parameters->alpha * (parameters->h_max - mean);
  } else if (transition == SM_TRANSITION_DECLINE) {
    mean -= parameters->beta * (mean - parameters->h_min);
  } else if (transition == SM_TRANSITION_RECOVERY) {
    mean += parameters->rho * (parameters->h_max - mean);
  }
  mean = mean < parameters->h_min ? parameters->h_min
                                  : mean > parameters->h_max ? parameters->h_max : mean;
  const double variance = state->variance + parameters->q * elapsed_days;
  const int records = has_level || transition != SM_TRANSITION_NONE;
  const int had_last = records ? 1 : state->has_last;
  const double last_at = records ? now_ms : state->last_at_ms;
  if (!has_level) {
    state->mean = mean;
    state->variance = variance;
    state->has_last = had_last;
    state->last_at_ms = last_at;
    return 0.0;
  }

  const double sd = sqrt(fmax(variance, 0.0025));
  double log_prior[SM_STATE_GRID];
  double log_weights[SM_STATE_GRID];
  double weights[SM_STATE_GRID];
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    const double z = (shape->state_grid[index] - mean) / sd;
    log_prior[index] = -0.5 * z * z;
  }
  const double normalizer = sm_batch_log_sum_exp(log_prior, SM_STATE_GRID);
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    log_weights[index] =
        log_prior[index] + shape->grm_log_likelihood[level][index] - normalizer;
  }
  const double posterior_normalizer = sm_batch_log_sum_exp(log_weights, SM_STATE_GRID);
  double posterior_mean = 0.0;
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    weights[index] = exp(log_weights[index] - posterior_normalizer);
    posterior_mean += shape->state_grid[index] * weights[index];
  }
  double posterior_variance = 0.0;
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    const double delta = shape->state_grid[index] - posterior_mean;
    posterior_variance += weights[index] * delta * delta;
  }
  state->mean = posterior_mean;
  state->variance = posterior_variance;
  state->has_last = had_last;
  state->last_at_ms = last_at;
  return posterior_normalizer;
}

static double sm_batch_assimilate(
    SmBatchState *state,
    const SmHabitParameters *parameters,
    const SmBatchShape *shape,
    const SmHabitObservation *row) {
  const double likelihood = sm_batch_step(
      state, parameters, shape, 1, row->level, SM_TRANSITION_NONE, row->at_ms);
  if (!isfinite(likelihood)) return likelihood;
  (void)sm_batch_step(
      state, parameters, shape, 0, -1, row->transition, row->at_ms);
  return likelihood;
}

static SmStatus sm_batch_forecast(
    const SmBatchState *state,
    const SmHabitParameters *parameters,
    const SmBatchShape *shape,
    int64_t at_ms,
    double probabilities[SM_ORDINAL_LEVELS]) {
  for (int level = 0; level < (int)SM_ORDINAL_LEVELS; level++) {
    SmBatchState copy = *state;
    const double likelihood = sm_batch_step(
        &copy, parameters, shape, 1, level, SM_TRANSITION_NONE, at_ms);
    probabilities[level] = exp(likelihood);
    if (!isfinite(probabilities[level])) {
      return SM_RUNTIME_FAILURE;
    }
  }
  return SM_OK;
}

static void sm_batch_set_prediction(
    SmForecastRow *row, int64_t at_ms, int actual, const double probabilities[SM_ORDINAL_LEVELS]) {
  row->at_ms = at_ms;
  row->actual = actual;
  for (size_t level = 0; level < SM_ORDINAL_LEVELS; level++) {
    row->probabilities[level] = probabilities[level];
  }
}

static double sm_batch_median(const double *history, size_t count) {
  double sorted[SM_HABIT_MAX_OBSERVATIONS];
  for (size_t index = 0; index < count; index++) sorted[index] = history[index];
  qsort(sorted, count, sizeof(double), sm_batch_compare_doubles);
  const size_t middle = count / 2;
  return count % 2 == 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2.0;
}

static double sm_batch_mean(const double *values, size_t count) {
  double total = 0.0;
  for (size_t index = 0; index < count; index++) total += values[index];
  return total / (double)count;
}

static size_t sm_batch_daily_losses(
    const SmForecastRow *rows,
    size_t row_count,
    const SmHabitObservation *test,
    double daily[SM_HABIT_MAX_OBSERVATIONS]) {
  double sums[SM_HABIT_MAX_OBSERVATIONS] = {0};
  size_t counts[SM_HABIT_MAX_OBSERVATIONS] = {0};
  size_t days = 0;
  for (size_t index = 0; index < row_count; index++) {
    const int64_t day = sm_batch_day(test[index].at_ms);
    if (index == 0 || day != sm_batch_day(test[index - 1].at_ms)) days++;
    const size_t current = days - 1;
    sums[current] += -log(fmax(rows[index].probabilities[rows[index].actual], DBL_EPSILON));
    counts[current]++;
  }
  for (size_t index = 0; index < days; index++) daily[index] = sums[index] / (double)counts[index];
  return days;
}

static int sm_batch_test_supports(
    const SmHabitObservation *test, size_t test_count, int key) {
  if (test_count == 0) return 0;
  const int64_t final_day = sm_batch_day(test[test_count - 1].at_ms);
  const SmHabitTransition transition = sm_batch_transition(key);
  int64_t days[SM_HABIT_MAX_OBSERVATIONS];
  size_t day_count = 0;
  for (size_t index = 0; index < test_count; index++) {
    const int64_t day = sm_batch_day(test[index].at_ms);
    if (test[index].level < 0 || test[index].transition != transition || day >= final_day) continue;
    int found = 0;
    for (size_t previous = 0; previous < day_count; previous++) {
      if (days[previous] == day) {
        found = 1;
        break;
      }
    }
    if (!found) days[day_count++] = day;
  }
  return day_count >= 1;
}

static SmStatus sm_batch_evaluate_rollout(
    const SmHabitObservation *train,
    size_t train_count,
    const SmHabitObservation *test,
    size_t test_count,
    const SmHabitParameters *prior,
    const SmHabitParameters *incumbent,
    const SmHabitParameters *math_parameters,
    SmPersonalFitBatch *batch,
    SmError *error) {
  SmPersonalEvaluation *evaluation = &batch->evaluation;
  SmBatchShape shape;
  const SmStatus shape_status = sm_batch_prepare_shape(&shape, incumbent, error);
  if (shape_status != SM_OK) return shape_status;

  SmBatchState state = {
      incumbent->h_min + (incumbent->h_max - incumbent->h_min) * 0.25, 0.5, 0, 0.0};
  SmBatchState incumbent_state = state;
  SmBatchState math_state = state;
  for (size_t index = 0; index < train_count; index++) {
    if (!isfinite(sm_batch_assimilate(&state, &evaluation->parameters, &shape, &train[index])) ||
        !isfinite(sm_batch_assimilate(&incumbent_state, incumbent, &shape, &train[index])) ||
        (evaluation->source_ai &&
         !isfinite(sm_batch_assimilate(&math_state, math_parameters, &shape, &train[index])))) {
      return sm_batch_fail(error, SM_RUNTIME_FAILURE, "non-finite rolling state");
    }
  }

  double history[SM_HABIT_MAX_OBSERVATIONS];
  size_t history_count = train_count;
  for (size_t index = 0; index < train_count; index++) history[index] = (double)train[index].level;
  double smoothed = history[0];
  for (size_t index = 1; index < history_count; index++) {
    smoothed = 0.35 * history[index] + 0.65 * smoothed;
  }
  const double center = (prior->h_max + prior->h_min) / 2.0;
  evaluation->baseline_predictions_present = 1;
  for (size_t baseline = 0; baseline <= SM_BASELINE_INCUMBENT; baseline++) {
    evaluation->baseline_present[baseline] = 1;
    evaluation->baseline_prediction_present[baseline] = 1;
  }
  if (evaluation->source_ai) {
    evaluation->baseline_present[SM_BASELINE_MATH] = 1;
    evaluation->baseline_prediction_present[SM_BASELINE_MATH] = 1;
  }

  for (size_t index = 0; index < test_count; index++) {
    const SmHabitObservation *row = &test[index];
    const int actual = row->level;
    double probabilities[SM_ORDINAL_LEVELS];
    for (int level = 0; level < (int)SM_ORDINAL_LEVELS; level++) {
      probabilities[level] = sm_batch_grm_probability(
          level, history[history_count - 1] - center, prior);
    }
    SmForecastRow *last =
        &evaluation->baseline_predictions[SM_BASELINE_LAST][index];
    sm_batch_set_prediction(last, row->at_ms, actual, probabilities);

    const double median = sm_batch_median(history, history_count);
    for (int level = 0; level < (int)SM_ORDINAL_LEVELS; level++) {
      probabilities[level] = sm_batch_grm_probability(level, median - center, prior);
    }
    sm_batch_set_prediction(
        &evaluation->baseline_predictions[SM_BASELINE_MEDIAN][index],
        row->at_ms, actual, probabilities);

    const double mean = sm_batch_mean(history, history_count);
    for (int level = 0; level < (int)SM_ORDINAL_LEVELS; level++) {
      probabilities[level] = sm_batch_grm_probability(level, mean - center, prior);
    }
    sm_batch_set_prediction(
        &evaluation->baseline_predictions[SM_BASELINE_MEAN][index], row->at_ms, actual, probabilities);
    for (int level = 0; level < (int)SM_ORDINAL_LEVELS; level++) {
      probabilities[level] = sm_batch_grm_probability(level, smoothed - center, prior);
    }
    sm_batch_set_prediction(
        &evaluation->baseline_predictions[SM_BASELINE_EWMA][index],
        row->at_ms, actual, probabilities);

    if (sm_batch_forecast(
            &incumbent_state, incumbent, &shape, row->at_ms, probabilities) != SM_OK) {
      return sm_batch_fail(error, SM_RUNTIME_FAILURE, "non-finite incumbent forecast");
    }
    sm_batch_set_prediction(
        &evaluation->baseline_predictions[SM_BASELINE_INCUMBENT][index],
        row->at_ms, actual, probabilities);
    if (sm_batch_forecast(
            &state, &evaluation->parameters, &shape, row->at_ms, probabilities) != SM_OK) {
      return sm_batch_fail(error, SM_RUNTIME_FAILURE, "non-finite candidate forecast");
    }
    sm_batch_set_prediction(&evaluation->predictions[index], row->at_ms, actual, probabilities);
    if (evaluation->source_ai) {
      if (sm_batch_forecast(
              &math_state, math_parameters, &shape, row->at_ms, probabilities) != SM_OK) {
        return sm_batch_fail(error, SM_RUNTIME_FAILURE, "non-finite math forecast");
      }
      sm_batch_set_prediction(
          &evaluation->baseline_predictions[SM_BASELINE_MATH][index],
          row->at_ms, actual, probabilities);
      if (!isfinite(sm_batch_assimilate(&math_state, math_parameters, &shape, row))) {
        return sm_batch_fail(error, SM_RUNTIME_FAILURE, "non-finite rolling state");
      }
    }
    if (!isfinite(sm_batch_assimilate(&state, &evaluation->parameters, &shape, row)) ||
        !isfinite(sm_batch_assimilate(&incumbent_state, incumbent, &shape, row))) {
      return sm_batch_fail(error, SM_RUNTIME_FAILURE, "non-finite rolling state");
    }
    history[history_count++] = (double)actual;
    smoothed = 0.35 * (double)actual + 0.65 * smoothed;
  }
  evaluation->prediction_count = test_count;
  for (size_t baseline = 0; baseline < SM_BASELINE_COUNT; baseline++) {
    if (evaluation->baseline_prediction_present[baseline]) {
      evaluation->baseline_prediction_counts[baseline] = test_count;
    }
  }

  if (sm_evaluate_ordinal_forecast(
          evaluation->predictions, test_count, &evaluation->candidate, error) != SM_OK) {
    return error != NULL && error->code != SM_OK ? error->code : SM_RUNTIME_FAILURE;
  }
  evaluation->candidate_present = 1;
  for (size_t baseline = 0; baseline < SM_BASELINE_COUNT; baseline++) {
    if (!evaluation->baseline_present[baseline]) continue;
    if (sm_evaluate_ordinal_forecast(
            evaluation->baseline_predictions[baseline], test_count,
            &evaluation->baselines[baseline], error) != SM_OK) {
      return error != NULL && error->code != SM_OK ? error->code : SM_RUNTIME_FAILURE;
    }
  }

  double candidate_days[SM_HABIT_MAX_OBSERVATIONS];
  const size_t candidate_day_count =
      sm_batch_daily_losses(evaluation->predictions, test_count, test, candidate_days);
  evaluation->candidate.ordinal_log_loss = sm_batch_mean(candidate_days, candidate_day_count);
  size_t block_length = candidate_day_count / 4;
  if (block_length > 7) block_length = 7;
  if (block_length < 2) block_length = 2;
  SmBootstrapInterval weakest = {0};
  for (size_t baseline = 0; baseline < SM_BASELINE_COUNT; baseline++) {
    if (!evaluation->baseline_present[baseline]) continue;
    double baseline_days[SM_HABIT_MAX_OBSERVATIONS];
    const size_t baseline_day_count = sm_batch_daily_losses(
        evaluation->baseline_predictions[baseline], test_count, test, baseline_days);
    if (baseline_day_count != candidate_day_count) {
      return sm_batch_fail(error, SM_RUNTIME_FAILURE, "mismatched holdout days");
    }
    evaluation->baselines[baseline].ordinal_log_loss =
        sm_batch_mean(baseline_days, baseline_day_count);
    double improvements[SM_HABIT_MAX_OBSERVATIONS];
    for (size_t index = 0; index < candidate_day_count; index++) {
      improvements[index] = baseline_days[index] - candidate_days[index];
    }
    SmBootstrapInterval interval = {0};
    const SmStatus bootstrap_status = sm_block_bootstrap(
        improvements, candidate_day_count, block_length, 1000, 20261129, &interval, error);
    if (bootstrap_status != SM_OK) return bootstrap_status;
    if (interval.present && (!weakest.present || interval.low < weakest.low)) weakest = interval;
  }

  int identifiable = 0;
  for (size_t index = 1; index < train_count; index++) {
    if (train[index].level != train[0].level) {
      identifiable = 1;
      break;
    }
  }
  int stable = 1;
  for (size_t index = 0; index < evaluation->candidate_key_count; index++) {
    const int key = evaluation->candidate_keys[index];
    const double mean = sm_batch_rate(&batch->fit.parameters, key);
    const double sd = batch->fit.posterior_sd[key];
    if (!(mean > 0.01 && mean < 0.99 && mean - 1.96 * sd > 0.0 &&
          mean + 1.96 * sd < 1.0)) {
      stable = 0;
      break;
    }
  }
  int tested = 1;
  for (size_t index = 0; index < evaluation->candidate_key_count; index++) {
    if (!sm_batch_test_supports(test, test_count, evaluation->candidate_keys[index])) {
      tested = 0;
      break;
    }
  }
  if (!tested) {
    snprintf(evaluation->validation.decision, sizeof(evaluation->validation.decision),
             "%s", "INCONCLUSIVE");
    snprintf(evaluation->validation.reason, sizeof(evaluation->validation.reason),
             "%s", "missing_later_holdout_for_fitted_transition");
  } else {
    sm_decide_model_promotion(
        &evaluation->candidate, evaluation->baseline_present, evaluation->baselines,
        train_count + test_count, batch->fit.distinct_days + candidate_day_count,
        candidate_day_count, evaluation->candidate_key_count, identifiable, stable, weakest,
        &evaluation->validation);
  }
  return SM_OK;
}

SmStatus sm_personal_fit_batch(
    const SmPersonalFitRequest *request,
    SmPersonalFitBatch *result,
    SmHabitFitWorkspace *workspace,
    SmError *error) {
  if (error != NULL) {
    error->code = SM_OK;
    error->message[0] = '\0';
  }
  if (request == NULL || result == NULL || workspace == NULL ||
      (request->fit.observation_count > 0 && request->fit.observations == NULL)) {
    return sm_batch_fail(error, SM_INVALID_ARGUMENT, "missing personal-fit argument");
  }
  memset(result, 0, sizeof(*result));
  if (request->fit.observation_count > SM_HABIT_MAX_OBSERVATIONS ||
      (request->has_tested_through &&
       (request->tested_through < 0 || request->tested_through > SM_MAX_DATE_MS)) ||
      request->proposal_key_count > 3 || (!request->has_proposal && request->proposal_key_count != 0)) {
    return sm_batch_fail(error, SM_INVALID_ARGUMENT, "invalid personal-fit bounds");
  }
  for (size_t index = 0; index < request->fit.observation_count; index++) {
    const SmHabitObservation *row = &request->fit.observations[index];
    if (row->at_ms < 0 || row->at_ms > SM_MAX_DATE_MS || row->level < -1 || row->level > 4 ||
        row->transition < SM_TRANSITION_NONE || row->transition > SM_TRANSITION_RECOVERY) {
      return sm_batch_fail(error, SM_INVALID_ARGUMENT, "invalid habit observation");
    }
  }
  int seen_proposal[3] = {0};
  for (size_t index = 0; index < request->proposal_key_count; index++) {
    const int key = request->proposal_keys[index];
    if (key < 0 || key > 2 || seen_proposal[key] || !request->proposal_present[key] ||
        !isfinite(request->proposal[key])) {
      return sm_batch_fail(error, SM_INVALID_ARGUMENT, "invalid AI habit rate proposal");
    }
    seen_proposal[key] = 1;
  }
  for (int key = 0; key < 3; key++) {
    if (request->proposal_present[key] != seen_proposal[key]) {
      return sm_batch_fail(error, SM_INVALID_ARGUMENT, "invalid AI habit rate proposal");
    }
  }

  SmHabitObservation sorted[SM_HABIT_MAX_OBSERVATIONS];
  size_t sorted_count = 0;
  for (size_t index = 0; index < request->fit.observation_count; index++) {
    if (request->fit.observations[index].level >= 0) {
      sorted[sorted_count++] = request->fit.observations[index];
    }
  }
  qsort(sorted, sorted_count, sizeof(SmHabitObservation), sm_batch_compare_observations);
  size_t chronological_count = 0;
  for (size_t start = 0; start < sorted_count;) {
    const SmHabitObservation first = sorted[start];
    size_t end = start + 1;
    int agrees = 1;
    while (end < sorted_count && sorted[end].at_ms == first.at_ms) {
      if (sorted[end].level != first.level || sorted[end].transition != first.transition) agrees = 0;
      end++;
    }
    if (agrees) sorted[chronological_count++] = first;
    start = end;
  }

  double first_test_day = INFINITY;
  const size_t days = sm_batch_distinct_days(sorted, chronological_count);
  if (days > 1) {
    /* days is in [2, SM_HABIT_MAX_OBSERVATIONS]. Use the exact TS boundary. */
    const size_t train_days = (days * 7) / 10;
    size_t day_index = 0;
    for (size_t index = 1; index < chronological_count; index++) {
      const int64_t day = sm_batch_day(sorted[index].at_ms);
      if (day != sm_batch_day(sorted[index - 1].at_ms) && ++day_index == train_days) {
        first_test_day = (double)day;
        break;
      }
    }
  }
  const double tested_day = request->has_tested_through
      ? floor((double)request->tested_through / SM_DAY_MS) : -INFINITY;
  const double test_start = fmax(first_test_day, tested_day + 1.0) * SM_DAY_MS;
  size_t train_count = 0;
  while (train_count < chronological_count &&
         (double)sorted[train_count].at_ms < test_start) {
    train_count++;
  }
  const size_t test_count = chronological_count - train_count;
  const SmHabitObservation *test = sorted + train_count;
  sm_batch_set_window(&result->evaluation.window, sorted, train_count, test, test_count);
  result->evaluation.holdout_count = test_count;

  SmHabitFitRequest fit_request = request->fit;
  fit_request.observations = sorted;
  fit_request.observation_count = train_count;
  const SmStatus fit_status = sm_habit_fit(&fit_request, &result->fit, workspace, error);
  if (fit_status != SM_OK) return fit_status;
  result->can_propose = result->fit.fitted && sm_batch_distinct_days(test, test_count) >= 8;
  sm_batch_training_summary(
      sorted, train_count, &result->fit, &request->fit.incumbent, &result->training_summary);

  for (size_t index = 0; index < request->proposal_key_count; index++) {
    const int key = request->proposal_keys[index];
    const double proposed = request->proposal[key];
    if (!sm_batch_fit_has_key(&result->fit, key) || !isfinite(proposed) || proposed < 0.02 ||
        proposed > 0.35 || fabs(proposed - sm_batch_rate(&result->fit.parameters, key)) > 0.1) {
      return sm_batch_fail(error, SM_INVALID_ARGUMENT, "invalid AI habit rate proposal");
    }
  }

  SmPersonalEvaluation *evaluation = &result->evaluation;
  SmHabitParameters math_parameters = request->fit.incumbent;
  int math_keys[3];
  size_t math_key_count = 0;
  for (size_t index = 0; index < result->fit.fitted_key_count; index++) {
    const int key = result->fit.fitted_keys[index];
    const double fitted = sm_batch_rate(&result->fit.parameters, key);
    if (fabs(fitted - sm_batch_rate(&request->fit.incumbent, key)) >= 0.005) {
      math_keys[math_key_count++] = key;
      sm_batch_set_rate(&math_parameters, key, fitted);
    }
  }
  int proposed_keys[3];
  size_t proposed_count = 0;
  for (size_t index = 0; index < request->proposal_key_count; index++) {
    const int key = request->proposal_keys[index];
    if (fabs(request->proposal[key] - sm_batch_rate(&request->fit.incumbent, key)) >= 0.005) {
      proposed_keys[proposed_count++] = key;
    }
  }
  evaluation->source_ai = proposed_count > 0;
  evaluation->parameters = evaluation->source_ai ? request->fit.incumbent : math_parameters;
  const int *comparison_keys = math_keys;
  size_t comparison_count = math_key_count;
  if (evaluation->source_ai) {
    comparison_keys = proposed_keys;
    comparison_count = proposed_count;
    for (size_t index = 0; index < proposed_count; index++) {
      sm_batch_set_rate(
          &evaluation->parameters, proposed_keys[index], request->proposal[proposed_keys[index]]);
    }
  }
  for (size_t index = 0; index < comparison_count; index++) {
    evaluation->candidate_keys[index] = comparison_keys[index];
  }
  evaluation->candidate_key_count = comparison_count;

  if (comparison_count == 0 || test_count == 0) {
    snprintf(evaluation->validation.decision, sizeof(evaluation->validation.decision),
             "%s", "INCONCLUSIVE");
    const char *reason = test_count == 0 ? "no_unused_holdout"
                         : result->fit.fitted ? "no_material_parameter_change"
                                              : "insufficient_or_unidentifiable_evidence";
    snprintf(evaluation->validation.reason, sizeof(evaluation->validation.reason), "%s", reason);
    return SM_OK;
  }
  return sm_batch_evaluate_rollout(
      sorted, train_count, test, test_count, &request->fit.prior, &request->fit.incumbent,
      &math_parameters, result, error);
}
