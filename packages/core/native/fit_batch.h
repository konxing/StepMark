#ifndef STEPMARK_NATIVE_FIT_BATCH_H
#define STEPMARK_NATIVE_FIT_BATCH_H

#include "habit_fit.h"
#include "validation.h"

typedef struct {
  SmHabitFitRequest fit;
  int has_tested_through;
  int64_t tested_through;
  int has_proposal;
  int proposal_present[3];
  int proposal_keys[3];
  size_t proposal_key_count;
  double proposal[3];
} SmPersonalFitRequest;

typedef struct {
  int key;
  SmHabitTransition transition;
  double current;
  double math;
  size_t comparable_next_ratings;
  int has_mean_next_change;
  double mean_next_change;
} SmTrainingRateSummary;

typedef struct {
  size_t observation_days;
  size_t rating_counts[SM_ORDINAL_LEVELS];
  SmTrainingRateSummary rates[3];
  size_t rate_count;
} SmTrainingSummary;

typedef struct {
  int has_train_from;
  int64_t train_from;
  int has_train_through;
  int64_t train_through;
  int has_test_from;
  int64_t test_from;
  int has_test_through;
  int64_t test_through;
} SmPersonalWindow;

typedef struct {
  int source_ai;
  int candidate_keys[3];
  size_t candidate_key_count;
  SmHabitParameters parameters;
  int candidate_present;
  SmValidationMetrics candidate;
  int baseline_present[SM_BASELINE_COUNT];
  SmValidationMetrics baselines[SM_BASELINE_COUNT];
  SmPromotionDecision validation;
  size_t holdout_count;
  SmPersonalWindow window;
  SmForecastRow predictions[SM_HABIT_MAX_OBSERVATIONS];
  size_t prediction_count;
  int baseline_predictions_present;
  int baseline_prediction_present[SM_BASELINE_COUNT];
  SmForecastRow baseline_predictions[SM_BASELINE_COUNT][SM_HABIT_MAX_OBSERVATIONS];
  size_t baseline_prediction_counts[SM_BASELINE_COUNT];
} SmPersonalEvaluation;

typedef struct {
  SmHabitFitResult fit;
  int can_propose;
  SmTrainingSummary training_summary;
  SmPersonalEvaluation evaluation;
} SmPersonalFitBatch;

SmStatus sm_personal_fit_batch(
    const SmPersonalFitRequest *request,
    SmPersonalFitBatch *result,
    SmHabitFitWorkspace *workspace,
    SmError *error);

#endif
