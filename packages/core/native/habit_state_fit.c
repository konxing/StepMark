/* Reference implementation of fitHabitStateGrid for engine comparison only.
 * No allocation after startup, bounded inputs, no network or database access.
 * Keep constants and operation order aligned with packages/core/src/habit-state-space.ts.
 */
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#define MAX_OBS 500
#define STATE_GRID 81
#define MAX_GRID 14
#define MAX_CANDIDATES (MAX_GRID * MAX_GRID * MAX_GRID)
#define MAX_REPEATS 1000
#define DAY_MS 86400000.0
#define RATE_COUNT 3

static const double H_MIN = 0.0;
static const double H_MAX = 4.0;
static const double Q_SHARED = 0.02;
static const double DISCRIMINATION = 1.2;
static const double THRESHOLDS[4] = {-1.5, -0.5, 0.5, 1.5};
static const double PRIOR_ALPHA = 0.1;
static const double PRIOR_BETA = 0.08;
static const double PRIOR_RHO = 0.12;

typedef struct {
  double alpha;
  double beta;
  double rho;
} Rates;

typedef struct {
  double at_ms;
  int level; /* -1 means no observation */
  int transition; /* 0 none, 1 reinforcement, 2 decline, 3 recovery */
  long long day;
} Obs;

typedef struct {
  double mean;
  double variance;
  int has_last;
  double last_at_ms;
} State;

typedef struct {
  double times[MAX_GRID];
  int count;
} Grid;

static double rate_value(const Rates *rates, int key) {
  return key == 0 ? rates->alpha : key == 1 ? rates->beta : rates->rho;
}

static void rate_set(Rates *rates, int key, double value) {
  if (key == 0) rates->alpha = value;
  else if (key == 1) rates->beta = value;
  else rates->rho = value;
}

static double prior_value(int key) {
  return key == 0 ? PRIOR_ALPHA : key == 1 ? PRIOR_BETA : PRIOR_RHO;
}

static double clamped(double value, double low, double high) {
  return value < low ? low : value > high ? high : value;
}

static double sigmoid_c(double value) {
  if (value >= 0) {
    const double e = exp(-value);
    return 1.0 / (1.0 + e);
  }
  const double e = exp(value);
  return e / (1.0 + e);
}

static double grm_probability(int level, double theta, double discrimination) {
  double cumulative[4];
  for (int i = 0; i < 4; i++) cumulative[i] = sigmoid_c(discrimination * (theta - THRESHOLDS[i]));
  if (level == 0) return 1.0 - cumulative[0];
  if (level == 4) return cumulative[3];
  return cumulative[level - 1] - cumulative[level];
}

static double log_sum_exp(const double *values, int count) {
  double maximum = values[0];
  for (int i = 1; i < count; i++) if (values[i] > maximum) maximum = values[i];
  if (!isfinite(maximum)) return maximum;
  double sum = 0.0;
  for (int i = 0; i < count; i++) sum += exp(values[i] - maximum);
  return maximum + log(sum);
}

static void step_state(State *state, const Rates *rates, int has_level, int level,
                       int transition, double now_ms, double *log_likelihood) {
  const double elapsed_days =
      state->has_last ? fmax(0.0, (now_ms - state->last_at_ms) / DAY_MS) : 0.0;
  double mean = state->mean;
  if (transition == 1) mean += rates->alpha * (H_MAX - mean);
  else if (transition == 2) mean -= rates->beta * (mean - H_MIN);
  else if (transition == 3) mean += rates->rho * (H_MAX - mean);
  mean = clamped(mean, H_MIN, H_MAX);
  const double variance = state->variance + Q_SHARED * elapsed_days;
  const int records = has_level || transition != 0;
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
  double grid[STATE_GRID];
  double log_prior[STATE_GRID];
  double log_like[STATE_GRID];
  double log_weights[STATE_GRID];
  for (int i = 0; i < STATE_GRID; i++) {
    const double value = H_MIN + ((H_MAX - H_MIN) * (double)i) / (double)(STATE_GRID - 1);
    grid[i] = value;
    const double z = (value - mean) / sd;
    log_prior[i] = -0.5 * z * z;
    const double probability =
        grm_probability(level, value - (H_MIN + H_MAX) / 2.0, DISCRIMINATION);
    log_like[i] = log(fmax(probability, 1e-300));
  }
  const double normalizer = log_sum_exp(log_prior, STATE_GRID);
  for (int i = 0; i < STATE_GRID; i++) log_weights[i] = log_prior[i] + log_like[i] - normalizer;
  const double posterior_normalizer = log_sum_exp(log_weights, STATE_GRID);
  double weights[STATE_GRID];
  double posterior_mean = 0.0;
  for (int i = 0; i < STATE_GRID; i++) {
    weights[i] = exp(log_weights[i] - posterior_normalizer);
    posterior_mean += grid[i] * weights[i];
  }
  double posterior_variance = 0.0;
  for (int i = 0; i < STATE_GRID; i++) {
    const double delta = grid[i] - posterior_mean;
    posterior_variance += weights[i] * delta * delta;
  }
  state->mean = posterior_mean;
  state->variance = posterior_variance;
  state->has_last = had_last;
  state->last_at_ms = last_at;
  *log_likelihood = posterior_normalizer;
}

static double assimilate(State *state, const Rates *rates, const Obs *row) {
  double log_likelihood = 0.0;
  step_state(state, rates, 1, row->level, 0, row->at_ms, &log_likelihood);
  double transition_likelihood = 0.0;
  step_state(state, rates, 0, -1, row->transition, row->at_ms, &transition_likelihood);
  return log_likelihood;
}

static int supported_key(const Obs *rows, int count, int key, long long final_day) {
  const int mapped = key == 0 ? 1 : key == 1 ? 2 : 3;
  long long seen[MAX_OBS];
  int days = 0;
  for (int i = 0; i < count; i++) {
    if (rows[i].level < 0 || rows[i].transition != mapped) continue;
    if (!(rows[i].day < final_day)) continue;
    int found = 0;
    for (int j = 0; j < days; j++) if (seen[j] == rows[i].day) { found = 1; break; }
    if (!found) seen[days++] = rows[i].day;
  }
  return days >= 2;
}

static void build_grid(Grid *grid, int key, int supported, int fine_grid) {
  if (!supported) {
    grid->count = 1;
    grid->times[0] = prior_value(key);
    return;
  }
  const double base_values[7] = {0.02, 0.05, 0.1, 0.2, 0.35, prior_value(key), prior_value(key)};
  double base[7];
  int base_count = 0;
  for (int i = 0; i < 7; i++) {
    const double value = base_values[i];
    if (!(value > 0.0 && value < 1.0)) continue;
    int duplicate = 0;
    for (int j = 0; j < base_count; j++) if (base[j] == value) { duplicate = 1; break; }
    if (!duplicate) base[base_count++] = value;
  }
  for (int i = 1; i < base_count; i++) {
    const double value = base[i];
    int j = i - 1;
    while (j >= 0 && base[j] > value) { base[j + 1] = base[j]; j--; }
    base[j + 1] = value;
  }
  double values[MAX_GRID];
  int value_count = 0;
  for (int i = 0; i < base_count; i++) values[value_count++] = base[i];
  if (fine_grid) {
    for (int i = 0; i + 1 < base_count; i++) {
      const double midpoint = round(((base[i] + base[i + 1]) / 2.0) * 1000.0) / 1000.0;
      int duplicate = 0;
      for (int j = 0; j < value_count; j++) if (values[j] == midpoint) { duplicate = 1; break; }
      if (!duplicate) values[value_count++] = midpoint;
    }
    for (int i = 1; i < value_count; i++) {
      const double value = values[i];
      int j = i - 1;
      while (j >= 0 && values[j] > value) { values[j + 1] = values[j]; j--; }
      values[j + 1] = value;
    }
  }
  if (value_count > MAX_GRID) value_count = MAX_GRID;
  grid->count = value_count;
  for (int i = 0; i < value_count; i++) grid->times[i] = values[i];
}

static double logit_rate(double rate) {
  const double bounded = clamped(rate, 0.02, 0.98);
  return log(bounded / (1.0 - bounded));
}

static long long day_frequency(const Obs *rows, int count, long long day) {
  long long frequency = 0;
  for (int i = 0; i < count; i++) if (rows[i].day == day) frequency++;
  return frequency;
}

static int fit(const Obs *rows, int count, int fine_grid, Rates *out_rates, double out_sd[3],
               int *fitted_keys, int *key_count, long long *distinct_days, int *fitted) {
  long long distinct[MAX_OBS];
  int distinct_count = 0;
  for (int i = 0; i < count; i++) {
    int found = 0;
    for (int j = 0; j < distinct_count; j++) if (distinct[j] == rows[i].day) { found = 1; break; }
    if (!found) distinct[distinct_count++] = rows[i].day;
  }
  *distinct_days = distinct_count;
  *fitted = 0;
  *key_count = 0;
  if (count < 12 || distinct_count < 8) return 0;

  const long long final_day = rows[count - 1].day;
  for (int key = 0; key < RATE_COUNT; key++)
    if (supported_key(rows, count, key, final_day)) fitted_keys[(*key_count)++] = key;
  if (*key_count == 0) return 0;

  Grid grids[RATE_COUNT];
  for (int key = 0; key < RATE_COUNT; key++) {
    int supported = 0;
    for (int i = 0; i < *key_count; i++) if (fitted_keys[i] == key) supported = 1;
    build_grid(&grids[key], key, supported, fine_grid);
  }

  static double scores[MAX_CANDIDATES];
  static Rates candidates[MAX_CANDIDATES];
  int candidate_count = 0;
  for (int a = 0; a < grids[0].count; a++) {
    for (int b = 0; b < grids[1].count; b++) {
      for (int r = 0; r < grids[2].count; r++) {
        Rates rates = {grids[0].times[a], grids[1].times[b], grids[2].times[r]};
        double score = 0.0;
        for (int i = 0; i < *key_count; i++) {
          const int key = fitted_keys[i];
          const double delta = (logit_rate(rate_value(&rates, key)) - logit_rate(prior_value(key))) / 1.25;
          score -= 0.5 * delta * delta;
        }
        State state = {H_MIN + (H_MAX - H_MIN) * 0.25, 0.5, 0, 0.0};
        for (int i = 0; i < count; i++) {
          const double ll = assimilate(&state, &rates, &rows[i]);
          score += ll / (double)day_frequency(rows, count, rows[i].day);
        }
        candidates[candidate_count] = rates;
        scores[candidate_count++] = score;
      }
    }
  }

  double maximum = scores[0];
  for (int i = 1; i < candidate_count; i++) if (scores[i] > maximum) maximum = scores[i];
  double *weights = malloc(sizeof(double) * (size_t)candidate_count);
  if (!weights) return 0;
  double total = 0.0;
  for (int i = 0; i < candidate_count; i++) {
    weights[i] = exp(scores[i] - maximum);
    total += weights[i];
  }
  Rates incumbent = {PRIOR_ALPHA, PRIOR_BETA, PRIOR_RHO};
  Rates result = incumbent;
  for (int i = 0; i < *key_count; i++) {
    const int key = fitted_keys[i];
    double mean = 0.0;
    for (int c = 0; c < candidate_count; c++)
      mean += rate_value(&candidates[c], key) * weights[c];
    mean /= total;
    double variance = 0.0;
    for (int c = 0; c < candidate_count; c++) {
      const double delta = rate_value(&candidates[c], key) - mean;
      variance += weights[c] * delta * delta;
    }
    rate_set(&result, key, mean);
    out_sd[key] = sqrt(variance / total);
  }
  free(weights);
  *out_rates = result;
  *fitted = 1;
  return 1;
}

static double now_ms(void) {
  struct timespec ts;
  timespec_get(&ts, TIME_UTC);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

int main(int argc, char **argv) {
  if (argc < 5) {
    fprintf(stderr, "usage: %s <input> <fine 0|1> <repeats 1..1000> <warmup>\n", argv[0]);
    return 64;
  }
  const int fine_grid = atoi(argv[2]) == 1;
  const int repeats = atoi(argv[3]);
  const int warmup = atoi(argv[4]);
  if (repeats < 1 || repeats > MAX_REPEATS || warmup < 0 || warmup > MAX_REPEATS) {
    fprintf(stderr, "invalid repeats or warmup\n");
    return 64;
  }
  FILE *input = fopen(argv[1], "r");
  if (!input) {
    fprintf(stderr, "cannot open input\n");
    return 66;
  }
  static Obs rows[MAX_OBS];
  int count = 0;
  if (fscanf(input, "%d", &count) != 1 || count < 0 || count > MAX_OBS) {
    fclose(input);
    fprintf(stderr, "invalid observation count\n");
    return 65;
  }
  for (int i = 0; i < count; i++) {
    long long at_ms = 0;
    int level = -1;
    char transition[24];
    if (fscanf(input, "%lld %d %23s", &at_ms, &level, transition) != 3) {
      fclose(input);
      fprintf(stderr, "invalid observation row\n");
      return 65;
    }
    rows[i].at_ms = (double)at_ms;
    rows[i].level = level;
    rows[i].transition = strcmp(transition, "reinforcement") == 0 ? 1
                         : strcmp(transition, "decline") == 0     ? 2
                         : strcmp(transition, "recovery") == 0    ? 3
                                                                  : 0;
    rows[i].day = at_ms / (long long)DAY_MS;
  }
  fclose(input);

  Rates rates = {PRIOR_ALPHA, PRIOR_BETA, PRIOR_RHO};
  double sd[3] = {0.0, 0.0, 0.0};
  int fitted_keys[3] = {0, 0, 0};
  int key_count = 0;
  long long distinct_days = 0;
  int fitted = 0;
  static double times[MAX_REPEATS];
  for (int i = 0; i < warmup; i++) fit(rows, count, fine_grid, &rates, sd, fitted_keys, &key_count, &distinct_days, &fitted);
  for (int i = 0; i < repeats; i++) {
    const double started = now_ms();
    fit(rows, count, fine_grid, &rates, sd, fitted_keys, &key_count, &distinct_days, &fitted);
    times[i] = now_ms() - started;
  }

  printf("{\"fitted\":%d,\"evidence_count\":%d,\"distinct_days\":%lld,\"fitted_keys\":\"",
         fitted, count, distinct_days);
  for (int i = 0; i < key_count; i++) {
    if (i) printf(",");
    printf("%s", fitted_keys[i] == 0 ? "alpha" : fitted_keys[i] == 1 ? "beta" : "rho");
  }
  printf("\",\"alpha\":%.17g,\"beta\":%.17g,\"rho\":%.17g,\"sd_alpha\":%.17g,\"sd_beta\":%.17g,\"sd_rho\":%.17g,\"times_ms\":[",
         rates.alpha, rates.beta, rates.rho, sd[0], sd[1], sd[2]);
  for (int i = 0; i < repeats; i++) printf("%s%.17g", i ? "," : "", times[i]);
  printf("]}\n");
  return 0;
}
