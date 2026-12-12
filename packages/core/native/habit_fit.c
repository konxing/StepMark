#include "habit_fit.h"
#include "runtime.h"

#include <float.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SM_DAY_MS 86400000.0
#define SM_MAX_SAFE_TIMESTAMP INT64_C(8640000000000000)

typedef struct {
  double mean;
  double variance;
  int has_last;
  double last_at_ms;
} SmState;

typedef struct {
  double times[SM_RATE_GRID];
  double log_widths[SM_RATE_GRID];
  size_t count;
} SmGrid;

static void *sm_default_allocate(size_t size, void *context) {
  (void)context;
  return malloc(size);
}

static void sm_default_deallocate(void *pointer, size_t size, void *context) {
  (void)size;
  (void)context;
  free(pointer);
}

static SmStatus sm_fail(SmError *error, SmStatus status, const char *message) {
  if (error != NULL) {
    error->code = status;
    snprintf(error->message, sizeof(error->message), "%s", message);
  }
  return status;
}

SmHabitParameters sm_habit_default_parameters(void) {
  SmHabitParameters parameters = {0.1, 0.08, 0.12, 0.0, 4.0, 0.02, 1.2, {-1.5, -0.5, 0.5, 1.5}};
  return parameters;
}

const char *sm_habit_fit_engine_version(void) { return "stepmark-habit-fit-c17-v1"; }

SmHabitFitWorkspace *sm_workspace_create_with_allocator(
    size_t observation_capacity, const SmAllocator *allocator) {
  if (observation_capacity == 0 || observation_capacity > SM_HABIT_MAX_OBSERVATIONS ||
      allocator == NULL || allocator->allocate == NULL || allocator->deallocate == NULL) {
    return NULL;
  }
  const size_t base = sizeof(SmHabitFitWorkspace);
  if (observation_capacity > (SIZE_MAX - base) / sizeof(SmHabitRow)) return NULL;
  const size_t allocation_size = base + observation_capacity * sizeof(SmHabitRow);
  SmHabitFitWorkspace *workspace =
      (SmHabitFitWorkspace *)allocator->allocate(allocation_size, allocator->context);
  if (workspace == NULL) return NULL;
  memset(workspace, 0, allocation_size);
  workspace->allocator = *allocator;
  workspace->allocation_size = allocation_size;
  workspace->observation_capacity = observation_capacity;
  return workspace;
}

SmHabitFitWorkspace *sm_workspace_create(size_t observation_capacity) {
  SmAllocator allocator = {sm_default_allocate, sm_default_deallocate, NULL};
  return sm_workspace_create_with_allocator(observation_capacity, &allocator);
}

void sm_workspace_destroy(SmHabitFitWorkspace *workspace) {
  if (workspace == NULL) return;
  const SmAllocator allocator = workspace->allocator;
  const size_t allocation_size = workspace->allocation_size;
  allocator.deallocate(workspace, allocation_size, allocator.context);
}

static double sm_rate_value(const SmHabitParameters *parameters, int key) {
  return key == 0 ? parameters->alpha : key == 1 ? parameters->beta : parameters->rho;
}

static void sm_rate_set(SmHabitParameters *parameters, int key, double value) {
  if (key == 0) parameters->alpha = value;
  else if (key == 1) parameters->beta = value;
  else parameters->rho = value;
}

static int sm_valid_parameters(const SmHabitParameters *parameters) {
  const double rates[] = {parameters->alpha, parameters->beta, parameters->rho};
  for (size_t index = 0; index < 3; index++) {
    if (!isfinite(rates[index]) || rates[index] < 0.0 || rates[index] > 1.0) return 0;
  }
  if (!isfinite(parameters->h_min) || !isfinite(parameters->h_max) ||
      parameters->h_min < 0.0 || parameters->h_max > 4.0 ||
      parameters->h_min >= parameters->h_max || !isfinite(parameters->q) ||
      parameters->q < 0.0 || !isfinite(parameters->discrimination) ||
      parameters->discrimination <= 0.0) {
    return 0;
  }
  for (size_t index = 0; index < 4; index++) {
    if (!isfinite(parameters->thresholds[index]) ||
        (index > 0 && parameters->thresholds[index] <= parameters->thresholds[index - 1])) {
      return 0;
    }
  }
  return 1;
}

static int sm_compare_rows(const void *left, const void *right) {
  const SmHabitRow *a = (const SmHabitRow *)left;
  const SmHabitRow *b = (const SmHabitRow *)right;
  return a->at_ms < b->at_ms ? -1 : a->at_ms > b->at_ms ? 1 : 0;
}

static SmStatus sm_prepare_rows(
    const SmHabitFitRequest *request,
    SmHabitFitWorkspace *workspace,
    size_t *prepared_count,
    SmError *error) {
  for (size_t index = 0; index < request->observation_count; index++) {
    const SmHabitObservation *source = &request->observations[index];
    if (source->at_ms < 0 || source->at_ms > SM_MAX_SAFE_TIMESTAMP || source->level < -1 ||
        source->level > 4 || source->transition < SM_TRANSITION_NONE ||
        source->transition > SM_TRANSITION_RECOVERY) {
      return sm_fail(error, SM_INVALID_ARGUMENT, "invalid habit observation");
    }
    workspace->rows[index].at_ms = (double)source->at_ms;
    workspace->rows[index].level = source->level;
    workspace->rows[index].transition = (int)source->transition;
    workspace->rows[index].day = source->at_ms / INT64_C(86400000);
  }
  qsort(
      workspace->rows,
      request->observation_count,
      sizeof(SmHabitRow),
      sm_compare_rows);
  size_t output = 0;
  for (size_t start = 0; start < request->observation_count;) {
    const SmHabitRow first = workspace->rows[start];
    size_t end = start + 1;
    int agrees = 1;
    while (end < request->observation_count && workspace->rows[end].at_ms == first.at_ms) {
      if (workspace->rows[end].level != first.level ||
          workspace->rows[end].transition != first.transition) {
        agrees = 0;
      }
      end++;
    }
    if (agrees) workspace->rows[output++] = first;
    start = end;
  }
  *prepared_count = output;
  return SM_OK;
}

static double sm_clamped(double value, double low, double high) {
  return value < low ? low : value > high ? high : value;
}

static double sm_sigmoid(double value) {
  if (!isfinite(value)) return NAN;
  if (value >= 0.0) {
    const double exponential = exp(-value);
    return 1.0 / (1.0 + exponential);
  }
  const double exponential = exp(value);
  return exponential / (1.0 + exponential);
}

double sm_grm_probability(
    int level, double theta, const SmHabitParameters *parameters) {
  const double a = parameters->discrimination;
  const double above = level == 0 ? 1.0 : sm_sigmoid(a * (theta - parameters->thresholds[level - 1]));
  if (level == 4) return above;
  const double high = parameters->thresholds[level];
  const double difference = above - sm_sigmoid(a * (theta - high));
  if (difference >= sqrt(DBL_EPSILON) * above) return difference;
  /* Factor the logistic difference to avoid cancellation near saturation. */
  const double below = sm_sigmoid(a * (high - theta));
  if (level == 0) return below;
  return above * below * -expm1(a * (parameters->thresholds[level - 1] - high));
}

static double sm_log_sum_exp(const double *values, size_t count) {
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

static SmStatus sm_prepare_shape_cache(
    SmHabitFitWorkspace *workspace, const SmHabitParameters *parameters) {
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    workspace->state_grid[index] = parameters->h_min +
        ((parameters->h_max - parameters->h_min) * (double)index) /
            (double)(SM_STATE_GRID - 1);
  }
  const double center = (parameters->h_min + parameters->h_max) / 2.0;
  for (int level = 0; level < 5; level++) {
    for (size_t index = 0; index < SM_STATE_GRID; index++) {
      const double probability = sm_grm_probability(
          level, workspace->state_grid[index] - center, parameters);
      if (!isfinite(probability)) return SM_INVALID_ARGUMENT;
      workspace->grm_log_likelihood[level][index] = log(fmax(probability, 1e-300));
    }
  }
  return SM_OK;
}

static void sm_step_state(
    SmState *state,
    const SmHabitParameters *parameters,
    const SmHabitFitWorkspace *workspace,
    int has_level,
    int level,
    int transition,
    double now_ms,
    double *log_likelihood) {
  if (!isfinite(state->mean) || !isfinite(state->variance) || state->variance < 0.0 ||
      (state->has_last && !isfinite(state->last_at_ms)) || !isfinite(now_ms)) {
    *log_likelihood = NAN;
    return;
  }
  const double raw_elapsed = state->has_last ? (now_ms - state->last_at_ms) / SM_DAY_MS : 0.0;
  if (isnan(raw_elapsed)) {
    *log_likelihood = NAN;
    return;
  }
  const double elapsed_days = state->has_last ? fmax(0.0, raw_elapsed) : 0.0;
  double mean = state->mean;
  if (transition == SM_TRANSITION_REINFORCEMENT) {
    mean += parameters->alpha * (parameters->h_max - mean);
  } else if (transition == SM_TRANSITION_DECLINE) {
    mean -= parameters->beta * (mean - parameters->h_min);
  } else if (transition == SM_TRANSITION_RECOVERY) {
    mean += parameters->rho * (parameters->h_max - mean);
  }
  mean = sm_clamped(mean, parameters->h_min, parameters->h_max);
  const double variance = state->variance + parameters->q * elapsed_days;
  if (!isfinite(mean) || !isfinite(variance)) {
    *log_likelihood = NAN;
    return;
  }
  const int records = has_level || transition != SM_TRANSITION_NONE;
  const double last_at = records ? now_ms : state->last_at_ms;
  const int had_last = records ? 1 : state->has_last;

  if (!has_level) {
    state->mean = mean;
    state->variance = variance;
    state->has_last = had_last;
    state->last_at_ms = last_at;
    *log_likelihood = 0.0;
    return;
  }

  const double sd = sqrt(fmax(variance, 0.0025));
  double log_prior[SM_STATE_GRID];
  double log_weights[SM_STATE_GRID];
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    const double z = (workspace->state_grid[index] - mean) / sd;
    log_prior[index] = -0.5 * z * z;
  }
  const double normalizer = sm_log_sum_exp(log_prior, SM_STATE_GRID);
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    log_weights[index] = log_prior[index] +
        workspace->grm_log_likelihood[level][index] - normalizer;
  }
  const double posterior_normalizer = sm_log_sum_exp(log_weights, SM_STATE_GRID);
  double weights[SM_STATE_GRID];
  double posterior_mean = 0.0;
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    weights[index] = exp(log_weights[index] - posterior_normalizer);
    posterior_mean += workspace->state_grid[index] * weights[index];
  }
  double posterior_variance = 0.0;
  for (size_t index = 0; index < SM_STATE_GRID; index++) {
    const double delta = workspace->state_grid[index] - posterior_mean;
    posterior_variance += weights[index] * delta * delta;
  }
  state->mean = posterior_mean;
  state->variance = posterior_variance;
  state->has_last = had_last;
  state->last_at_ms = last_at;
  *log_likelihood = posterior_normalizer;
}

static double sm_assimilate(
    SmState *state,
    const SmHabitParameters *parameters,
    const SmHabitFitWorkspace *workspace,
    const SmHabitRow *row) {
  double log_likelihood = 0.0;
  sm_step_state(
      state, parameters, workspace, 1, row->level, SM_TRANSITION_NONE, row->at_ms,
      &log_likelihood);
  if (!isfinite(log_likelihood)) return log_likelihood;
  double transition_likelihood = 0.0;
  sm_step_state(
      state, parameters, workspace, 0, -1, row->transition, row->at_ms,
      &transition_likelihood);
  return log_likelihood;
}

static int sm_supported_key(
    const SmHabitRow *rows, size_t count, int key, int64_t final_day) {
  const int mapped = key == 0 ? SM_TRANSITION_REINFORCEMENT
                              : key == 1 ? SM_TRANSITION_DECLINE : SM_TRANSITION_RECOVERY;
  int64_t seen[SM_HABIT_MAX_OBSERVATIONS];
  size_t days = 0;
  for (size_t index = 0; index < count; index++) {
    if (rows[index].level < 0 || rows[index].transition != mapped || rows[index].day >= final_day) {
      continue;
    }
    int found = 0;
    for (size_t day = 0; day < days; day++) {
      if (seen[day] == rows[index].day) {
        found = 1;
        break;
      }
    }
    if (!found) seen[days++] = rows[index].day;
  }
  return days >= 2;
}

static double sm_decimal_3(double value) {
  _Static_assert(LDBL_MANT_DIG >= 63, "exact toFixed equivalence requires 63-bit long double");
  const long double scaled = (long double)value * 1000.0L;
  const int64_t lower = (int64_t)scaled;
  const long double fraction = scaled - (long double)lower;
  const int64_t rounded = lower + (fraction >= 0.5L ? 1 : 0);
  return (double)rounded / 1000.0;
}

static void sm_build_grid(
    SmGrid *grid,
    int key,
    int supported,
    int fine_grid,
    const SmHabitParameters *prior,
    const SmHabitParameters *incumbent) {
  if (!supported) {
    grid->count = 1;
    grid->times[0] = sm_rate_value(incumbent, key);
    grid->log_widths[0] = 0.0;
    return;
  }
  const double base_values[7] = {
      0.02, 0.05, 0.1, 0.2, 0.35, sm_rate_value(prior, key), sm_rate_value(incumbent, key)};
  double base[7];
  size_t base_count = 0;
  for (size_t index = 0; index < 7; index++) {
    const double value = base_values[index];
    if (!(value > 0.0 && value < 1.0)) continue;
    int duplicate = 0;
    for (size_t previous = 0; previous < base_count; previous++) {
      if (base[previous] == value) {
        duplicate = 1;
        break;
      }
    }
    if (!duplicate) base[base_count++] = value;
  }
  for (size_t index = 1; index < base_count; index++) {
    const double value = base[index];
    size_t position = index;
    while (position > 0 && base[position - 1] > value) {
      base[position] = base[position - 1];
      position--;
    }
    base[position] = value;
  }
  double values[SM_RATE_GRID];
  size_t value_count = 0;
  for (size_t index = 0; index < base_count; index++) values[value_count++] = base[index];
  if (fine_grid) {
    for (size_t index = 0; index + 1 < base_count; index++) {
      const double midpoint = sm_decimal_3((base[index] + base[index + 1]) / 2.0);
      if (!(midpoint > base[0] && midpoint < base[base_count - 1])) continue;
      int duplicate = 0;
      for (size_t previous = 0; previous < value_count; previous++) {
        if (values[previous] == midpoint) {
          duplicate = 1;
          break;
        }
      }
      if (!duplicate) values[value_count++] = midpoint;
    }
    for (size_t index = 1; index < value_count; index++) {
      const double value = values[index];
      size_t position = index;
      while (position > 0 && values[position - 1] > value) {
        values[position] = values[position - 1];
        position--;
      }
      values[position] = value;
    }
  }
  if (value_count > SM_RATE_GRID) value_count = SM_RATE_GRID;
  grid->count = value_count;
  for (size_t index = 0; index < value_count; index++) {
    grid->times[index] = values[index];
    const double left = values[index == 0 ? index : index - 1];
    const double right = values[index + 1 == value_count ? index : index + 1];
    grid->log_widths[index] = log((right - left) / 2.0);
  }
}

static double sm_logit_rate(double rate) {
  const double bounded = sm_clamped(rate, 0.02, 0.98);
  return log(bounded / (1.0 - bounded));
}

static int64_t sm_day_frequency(const SmHabitRow *rows, size_t count, int64_t day) {
  int64_t frequency = 0;
  for (size_t index = 0; index < count; index++) {
    if (rows[index].day == day) frequency++;
  }
  return frequency;
}

typedef struct {
  SmHabitFitWorkspace *workspace;
  size_t count;
} SmScoreContext;

static void sm_score_candidate(size_t index, void *context) {
  SmScoreContext *score_context = (SmScoreContext *)context;
  SmHabitFitWorkspace *workspace = score_context->workspace;
  const SmHabitParameters *parameters = &workspace->candidates[index];
  double score = workspace->scores[index];
  SmState state = {
      parameters->h_min + (parameters->h_max - parameters->h_min) * 0.25, 0.5, 0, 0.0};
  for (size_t row = 0; row < score_context->count; row++) {
    const double likelihood = sm_assimilate(&state, parameters, workspace, &workspace->rows[row]);
    if (!isfinite(likelihood)) {
      workspace->scores[index] = NAN;
      return;
    }
    score += likelihood /
        (double)sm_day_frequency(workspace->rows, score_context->count, workspace->rows[row].day);
  }
  workspace->scores[index] = score;
}

SmStatus sm_habit_fit(
    const SmHabitFitRequest *request,
    SmHabitFitResult *result,
    SmHabitFitWorkspace *workspace,
    SmError *error) {
  if (error != NULL) {
    error->code = SM_OK;
    error->message[0] = '\0';
  }
  if (request == NULL || result == NULL || workspace == NULL ||
      (request->observation_count > 0 && request->observations == NULL)) {
    return sm_fail(error, SM_INVALID_ARGUMENT, "missing fit argument");
  }
  memset(result, 0, sizeof(*result));
  if (request->observation_count > SM_HABIT_MAX_OBSERVATIONS ||
      request->observation_count > workspace->observation_capacity ||
      (request->fine_grid != 0 && request->fine_grid != 1) || request->max_threads == 0 ||
      request->max_threads > SM_HABIT_MAX_THREADS) {
    return sm_fail(error, SM_INVALID_ARGUMENT, "invalid fit bounds");
  }
  if (!sm_valid_parameters(&request->prior) || !sm_valid_parameters(&request->incumbent)) {
    return sm_fail(error, SM_INVALID_ARGUMENT, "invalid habit state parameters");
  }

  size_t count = 0;
  const SmStatus prepare_status = sm_prepare_rows(request, workspace, &count, error);
  if (prepare_status != SM_OK) return prepare_status;
  result->parameters = request->incumbent;
  result->evidence_count = count;
  for (size_t index = 0; index < count; index++) {
    if (index == 0 || workspace->rows[index].day != workspace->rows[index - 1].day) {
      result->distinct_days++;
    }
  }
  int fitted_keys[SM_RATE_COUNT];
  size_t key_count = 0;
  if (count > 0) {
    const int64_t final_day = workspace->rows[count - 1].day;
    for (int key = 0; key < (int)SM_RATE_COUNT; key++) {
      if (sm_supported_key(workspace->rows, count, key, final_day)) fitted_keys[key_count++] = key;
    }
  }
  int missing_level = 0;
  for (size_t index = 0; index < count; index++) {
    if (workspace->rows[index].level < 0) missing_level = 1;
  }
  if (count < 12 || result->distinct_days < 8 || key_count == 0 || missing_level) {
    return SM_OK;
  }
  for (size_t index = 0; index < key_count; index++) result->fitted_keys[index] = fitted_keys[index];
  result->fitted_key_count = key_count;

  SmGrid grids[SM_RATE_COUNT];
  for (int key = 0; key < (int)SM_RATE_COUNT; key++) {
    int supported = 0;
    for (size_t index = 0; index < key_count; index++) {
      if (fitted_keys[index] == key) supported = 1;
    }
    sm_build_grid(&grids[key], key, supported, request->fine_grid, &request->prior, &request->incumbent);
  }
  const SmStatus shape_status = sm_prepare_shape_cache(workspace, &request->incumbent);
  if (shape_status != SM_OK) return sm_fail(error, shape_status, "invalid sigmoid input");

  size_t candidate_count = 0;
  for (size_t alpha = 0; alpha < grids[0].count; alpha++) {
    for (size_t beta = 0; beta < grids[1].count; beta++) {
      for (size_t rho = 0; rho < grids[2].count; rho++) {
        SmHabitParameters parameters = request->incumbent;
        parameters.alpha = grids[0].times[alpha];
        parameters.beta = grids[1].times[beta];
        parameters.rho = grids[2].times[rho];
        double score = grids[0].log_widths[alpha] + grids[1].log_widths[beta] +
            grids[2].log_widths[rho];
        for (size_t index = 0; index < key_count; index++) {
          const int key = fitted_keys[index];
          const double delta =
              (sm_logit_rate(sm_rate_value(&parameters, key)) -
               sm_logit_rate(sm_rate_value(&request->prior, key))) /
              1.25;
          score -= 0.5 * delta * delta;
        }
        workspace->candidates[candidate_count] = parameters;
        workspace->scores[candidate_count] = score;
        candidate_count++;
      }
    }
  }
  result->iterations = (uint64_t)candidate_count;
  SmScoreContext score_context = {workspace, count};
  const SmStatus runtime_status = sm_runtime_map(
      0, candidate_count, sm_score_candidate, &score_context, request->max_threads);
  if (runtime_status != SM_OK) return sm_fail(error, runtime_status, "candidate runtime failed");
  for (size_t index = 0; index < candidate_count; index++) {
    if (!isfinite(workspace->scores[index])) {
      return sm_fail(error, SM_INVALID_ARGUMENT, "non-finite fit intermediate");
    }
  }

  double maximum = workspace->scores[0];
  for (size_t index = 1; index < candidate_count; index++) {
    if (workspace->scores[index] > maximum) maximum = workspace->scores[index];
  }
  double total = 0.0;
  for (size_t index = 0; index < candidate_count; index++) {
    workspace->weights[index] = exp(workspace->scores[index] - maximum);
    total += workspace->weights[index];
  }
  if (!isfinite(maximum) || !isfinite(total) || total <= 0.0) {
    return sm_fail(error, SM_RUNTIME_FAILURE, "non-finite fit normalization");
  }
  for (size_t index = 0; index < key_count; index++) {
    const int key = fitted_keys[index];
    double mean = 0.0;
    for (size_t candidate = 0; candidate < candidate_count; candidate++) {
      mean += sm_rate_value(&workspace->candidates[candidate], key) * workspace->weights[candidate];
    }
    mean /= total;
    double variance = 0.0;
    for (size_t candidate = 0; candidate < candidate_count; candidate++) {
      const double delta = sm_rate_value(&workspace->candidates[candidate], key) - mean;
      variance += workspace->weights[candidate] * delta * delta;
    }
    sm_rate_set(&result->parameters, key, mean);
    result->posterior_sd[key] = sqrt(variance / total);
    if (!isfinite(mean) || !isfinite(result->posterior_sd[key])) {
      return sm_fail(error, SM_RUNTIME_FAILURE, "non-finite fit result");
    }
  }
  result->fitted = 1;
  return SM_OK;
}
