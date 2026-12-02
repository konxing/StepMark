#ifndef STEPMARK_NATIVE_VALIDATION_H
#define STEPMARK_NATIVE_VALIDATION_H

#include "stepmark_habit_fit.h"

#define SM_BASELINE_COUNT 6u
#define SM_ORDINAL_LEVELS 5u

typedef enum {
  SM_BASELINE_LAST = 0,
  SM_BASELINE_MEDIAN = 1,
  SM_BASELINE_MEAN = 2,
  SM_BASELINE_EWMA = 3,
  SM_BASELINE_INCUMBENT = 4,
  SM_BASELINE_MATH = 5
} SmBaseline;

typedef struct {
  int64_t at_ms;
  int actual;
  double probabilities[SM_ORDINAL_LEVELS];
} SmForecastRow;

typedef struct {
  double ordinal_log_loss;
  double mae;
  double rmse;
  int has_weighted_kappa;
  double weighted_kappa;
  int has_interval_coverage;
  double interval_coverage;
  int has_interval_width;
  double interval_width;
} SmValidationMetrics;

typedef struct {
  int present;
  double low;
  double high;
} SmBootstrapInterval;

typedef struct {
  char decision[14];
  char reason[96];
} SmPromotionDecision;

SmStatus sm_evaluate_ordinal_forecast(
    const SmForecastRow *rows,
    size_t count,
    SmValidationMetrics *result,
    SmError *error);

SmStatus sm_block_bootstrap(
    const double *values,
    size_t count,
    size_t block_length,
    size_t iterations,
    int64_t seed,
    SmBootstrapInterval *result,
    SmError *error);

int sm_check_identifiability(
    const double *parameters, size_t count, size_t evidence_count);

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
    SmPromotionDecision *result);

#endif
