#include "stepmark_habit_fit.h"
#include "fit_batch.h"
#include "protocol.h"
#include "runtime.h"
#include "validation.h"

#include <assert.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define DAY_MS INT64_C(86400000)

static SmHabitObservation observations[501];

static void fill_observations(size_t count) {
  static const int levels[] = {1, 3, 2, 4, 2, 3, 4, 1};
  static const SmHabitTransition transitions[] = {
    SM_TRANSITION_REINFORCEMENT,
    SM_TRANSITION_DECLINE,
    SM_TRANSITION_RECOVERY,
    SM_TRANSITION_NONE,
    SM_TRANSITION_REINFORCEMENT,
    SM_TRANSITION_NONE
  };
  for (size_t index = 0; index < count; index++) {
    observations[index].at_ms = (int64_t)index * DAY_MS;
    observations[index].level = levels[index % 8];
    observations[index].transition = transitions[index % 6];
  }
}

static void assert_close(double actual, double expected) {
  assert(isfinite(actual));
  assert(fabs(actual - expected) <= 1e-12);
}

static void assert_parameters_equal(SmHabitParameters a, SmHabitParameters b) {
  assert(a.alpha == b.alpha);
  assert(a.beta == b.beta);
  assert(a.rho == b.rho);
  assert(a.h_min == b.h_min);
  assert(a.h_max == b.h_max);
  assert(a.q == b.q);
  assert(a.discrimination == b.discrimination);
  for (size_t index = 0; index < 4; index++) assert(a.thresholds[index] == b.thresholds[index]);
}

static void assert_results_equal(SmHabitFitResult a, SmHabitFitResult b) {
  assert(a.fitted == b.fitted);
  assert_parameters_equal(a.parameters, b.parameters);
  assert(a.fitted_key_count == b.fitted_key_count);
  assert(a.evidence_count == b.evidence_count);
  assert(a.distinct_days == b.distinct_days);
  assert(a.iterations == b.iterations);
  for (size_t index = 0; index < 3; index++) {
    assert(a.fitted_keys[index] == b.fitted_keys[index]);
    assert(a.posterior_sd[index] == b.posterior_sd[index]);
  }
}

static SmHabitFitRequest request_for(size_t count, int fine_grid, size_t max_threads) {
  SmHabitParameters prior = sm_habit_default_parameters();
  SmHabitFitRequest request;
  request.observations = observations;
  request.observation_count = count;
  request.prior = prior;
  request.incumbent = prior;
  request.fine_grid = fine_grid;
  request.max_threads = max_threads;
  return request;
}

static void test_workloads_grids_and_threads(void) {
  const size_t counts[] = {12, 50, 100, 500};
  for (size_t workload = 0; workload < 4; workload++) {
    fill_observations(counts[workload]);
    for (int fine_grid = 0; fine_grid <= 1; fine_grid++) {
      SmHabitFitResult single = {0};
      SmHabitFitResult parallel = {0};
      SmHabitFitResult repeated = {0};
      SmHabitFitWorkspace *single_workspace = sm_workspace_create(counts[workload]);
      SmHabitFitWorkspace *parallel_workspace = sm_workspace_create(counts[workload]);
      SmHabitFitWorkspace *repeat_workspace = sm_workspace_create(counts[workload]);
      SmError error = {0};
      assert(single_workspace != NULL);
      assert(parallel_workspace != NULL);
      assert(repeat_workspace != NULL);
      SmHabitFitRequest one = request_for(counts[workload], fine_grid, 1);
      SmHabitFitRequest two = request_for(counts[workload], fine_grid, 2);
      assert(sm_habit_fit(&one, &single, single_workspace, &error) == SM_OK);
      assert(sm_habit_fit(&two, &parallel, parallel_workspace, &error) == SM_OK);
      assert(sm_habit_fit(&two, &repeated, repeat_workspace, &error) == SM_OK);
      assert(single.fitted == 1);
      assert(single.iterations > 0);
      assert_results_equal(single, parallel);
      assert_results_equal(parallel, repeated);
      sm_workspace_destroy(single_workspace);
      sm_workspace_destroy(parallel_workspace);
      sm_workspace_destroy(repeat_workspace);
    }
  }
}

static void test_validation_and_chronology(void) {
  SmError error = {0};
  SmHabitFitResult result = {0};
  SmHabitFitWorkspace *workspace = sm_workspace_create(500);
  assert(workspace != NULL);
  fill_observations(12);
  SmHabitFitRequest request = request_for(12, 0, 1);

  assert(sm_habit_fit(NULL, &result, workspace, &error) == SM_INVALID_ARGUMENT);
  assert(sm_habit_fit(&request, NULL, workspace, &error) == SM_INVALID_ARGUMENT);
  assert(sm_habit_fit(&request, &result, NULL, &error) == SM_INVALID_ARGUMENT);

  request.observation_count = 501;
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_INVALID_ARGUMENT);
  request = request_for(12, 0, 1);
  request.max_threads = 0;
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_INVALID_ARGUMENT);
  request = request_for(12, 0, 1);
  request.prior.alpha = NAN;
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_INVALID_ARGUMENT);
  request = request_for(12, 0, 1);
  observations[0].at_ms = -1;
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_INVALID_ARGUMENT);
  fill_observations(12);
  observations[0].level = 5;
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_INVALID_ARGUMENT);
  fill_observations(12);
  observations[0].transition = (SmHabitTransition)99;
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_INVALID_ARGUMENT);
  assert(sm_habit_fit(&request, &result, workspace, NULL) == SM_INVALID_ARGUMENT);
  fill_observations(12);
  observations[0].level = -1;
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_OK);
  assert(result.fitted == 0);

  observations[0].at_ms = DAY_MS;
  observations[0].level = 2;
  observations[0].transition = SM_TRANSITION_NONE;
  observations[1] = observations[0];
  observations[2] = observations[0];
  observations[2].level = 3;
  request = request_for(3, 0, 1);
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_OK);
  assert(result.evidence_count == 0);
  observations[2] = observations[0];
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_OK);
  assert(result.evidence_count == 1);
  assert(result.distinct_days == 1);

  sm_workspace_destroy(workspace);
  assert(sm_workspace_create(0) == NULL);
  assert(sm_workspace_create(501) == NULL);
}

static void test_custom_prior_and_incumbent(void) {
  fill_observations(12);
  SmHabitFitRequest request = request_for(12, 1, 2);
  request.prior.alpha = 0.09;
  request.incumbent.alpha = 0.2;
  request.incumbent.beta = 0.1;
  request.incumbent.rho = 0.15;
  SmHabitFitWorkspace *workspace = sm_workspace_create(12);
  SmHabitFitResult result = {0};
  SmError error = {0};
  assert(workspace != NULL);
  assert(sm_habit_fit(&request, &result, workspace, &error) == SM_OK);
  assert(result.fitted == 1);
  assert(result.parameters.alpha > 0.0 && result.parameters.alpha < 1.0);
  assert(result.parameters.h_min == request.incumbent.h_min);
  assert(result.parameters.h_max == request.incumbent.h_max);
  sm_workspace_destroy(workspace);
}

static void *failing_allocate(size_t size, void *context) {
  (void)size;
  (void)context;
  return NULL;
}

static void failing_deallocate(void *pointer, size_t size, void *context) {
  (void)pointer;
  (void)size;
  (void)context;
  assert(0 && "failed allocation must not be freed");
}

static void test_allocation_failure(void) {
  SmAllocator allocator = {failing_allocate, failing_deallocate, NULL};
  assert(sm_workspace_create_with_allocator(500, &allocator) == NULL);
}

typedef struct {
  size_t allocated_size;
  size_t freed_size;
  int calls;
} TrackingAllocator;

static void *tracking_allocate(size_t size, void *context) {
  TrackingAllocator *tracking = (TrackingAllocator *)context;
  tracking->allocated_size = size;
  tracking->calls++;
  return malloc(size);
}

static void tracking_deallocate(void *pointer, size_t size, void *context) {
  TrackingAllocator *tracking = (TrackingAllocator *)context;
  tracking->freed_size = size;
  tracking->calls++;
  free(pointer);
}

static void test_successful_allocation_ownership(void) {
  TrackingAllocator tracking = {0, 0, 0};
  SmAllocator allocator = {tracking_allocate, tracking_deallocate, &tracking};
  SmHabitFitWorkspace *workspace = sm_workspace_create_with_allocator(50, &allocator);
  assert(workspace != NULL);
  assert(tracking.allocated_size > 0);
  assert(tracking.calls == 1);
  sm_workspace_destroy(workspace);
  assert(tracking.freed_size == tracking.allocated_size);
  assert(tracking.calls == 2);
}

static void test_monotonic_runtime_clock(void) {
  const double first = sm_runtime_monotonic_ms();
  const double second = sm_runtime_monotonic_ms();
  assert(first >= 0.0);
  assert(second >= first);
}

typedef struct {
  SmHabitFitRequest request;
  SmHabitFitWorkspace *workspace;
  SmStatus status;
} ConcurrentFit;

static void run_concurrent_fit(size_t index, void *context) {
  ConcurrentFit *fits = (ConcurrentFit *)context;
  SmHabitFitResult result = {0};
  SmError error = {0};
  fits[index].status = sm_habit_fit(&fits[index].request, &result, fits[index].workspace, &error);
  assert(result.fitted == 1);
}

static void test_independent_workspaces_in_parallel(void) {
  fill_observations(50);
  ConcurrentFit fits[2];
  for (size_t index = 0; index < 2; index++) {
    fits[index].request = request_for(50, 0, 1);
    fits[index].workspace = sm_workspace_create(50);
    fits[index].status = SM_INVALID_ARGUMENT;
    assert(fits[index].workspace != NULL);
  }
  assert(sm_runtime_map(0, 2, run_concurrent_fit, fits, 2) == SM_OK);
  assert(fits[0].status == SM_OK);
  assert(fits[1].status == SM_OK);
  for (size_t index = 0; index < 2; index++) sm_workspace_destroy(fits[index].workspace);
}

static void test_protocol_response_validation(void) {
  SmHabitFitResult result = {0};
  result.parameters = sm_habit_default_parameters();
  result.fitted_key_count = 4;
  FILE *output = tmpfile();
  assert(output != NULL);
  assert(sm_protocol_write_fit(output, 1, &result, 0.0) == 0);
  result.fitted_key_count = 1;
  result.fitted = 0;
  assert(sm_protocol_write_fit(output, 1, &result, 0.0) == 0);
  result.fitted_key_count = 0;
  result.fitted = 1;
  assert(sm_protocol_write_fit(output, 1, &result, 0.0) == 0);
  fclose(output);
}

static void test_validation_metrics_and_bootstrap(void) {
  SmForecastRow rows[3] = {
      {0, 0, {0.8, 0.1, 0.05, 0.03, 0.02}},
      {1, 4, {0.01, 0.02, 0.03, 0.14, 0.8}},
      {2, 2, {0.1, 0.2, 0.4, 0.2, 0.1}}
  };
  SmValidationMetrics metrics = {0};
  SmError error = {0};
  assert(sm_evaluate_ordinal_forecast(rows, 3, &metrics, &error) == SM_OK);
  assert_close(metrics.ordinal_log_loss, 0.45419261150085816);
  assert_close(metrics.mae, 0.0);
  assert_close(metrics.rmse, 0.0);
  assert(metrics.has_weighted_kappa == 1);
  assert_close(metrics.weighted_kappa, 1.0);
  assert(metrics.has_interval_coverage == 0);
  assert(metrics.has_interval_width == 0);

  SmForecastRow constant = {0, 0, {1.0, 0.0, 0.0, 0.0, 0.0}};
  assert(sm_evaluate_ordinal_forecast(&constant, 1, &metrics, &error) == SM_OK);
  assert(metrics.has_weighted_kappa == 0);
  assert(sm_evaluate_ordinal_forecast(rows, 0, &metrics, &error) == SM_INVALID_ARGUMENT);
  rows[0].probabilities[0] = NAN;
  assert(sm_evaluate_ordinal_forecast(rows, 3, &metrics, &error) == SM_INVALID_ARGUMENT);
  rows[0].probabilities[0] = 0.8;

  double values[40];
  for (size_t index = 0; index < 40; index++) values[index] = (double)(index % 7);
  SmBootstrapInterval interval = {0};
  assert(sm_block_bootstrap(values, 40, 5, 500, 7, &interval, &error) == SM_OK);
  assert(interval.present == 1);
  assert_close(interval.low, 2.45);
  assert_close(interval.high, 3.3131249999999994);
  assert(sm_block_bootstrap(values, 5, 5, 500, 7, &interval, &error) == SM_OK);
  assert(interval.present == 0);
  assert(sm_block_bootstrap(values, 40, 1, 500, 7, &interval, &error) == SM_INVALID_ARGUMENT);
  assert(sm_block_bootstrap(values, 40, 5, 199, 7, &interval, &error) == SM_INVALID_ARGUMENT);

  SmValidationMetrics candidate = {0};
  SmValidationMetrics baselines[SM_BASELINE_COUNT] = {{0}};
  int present[SM_BASELINE_COUNT] = {0};
  candidate.ordinal_log_loss = 0.8;
  present[SM_BASELINE_MEDIAN] = 1;
  baselines[SM_BASELINE_MEDIAN].ordinal_log_loss = 1.0;
  SmPromotionDecision decision = {0};
  sm_decide_model_promotion(
      &candidate, present, baselines, 20, 12, 8, 1, 1, 1, interval, &decision);
  assert(strcmp(decision.decision, "INCONCLUSIVE") == 0);
  assert(strcmp(decision.reason, "improvement_interval_not_supported") == 0);
  interval.present = 1;
  interval.low = 0.01;
  interval.high = 0.2;
  sm_decide_model_promotion(
      &candidate, present, baselines, 20, 12, 8, 1, 1, 1, interval, &decision);
  assert(strcmp(decision.decision, "ADOPT") == 0);
  assert(strcmp(decision.reason, "beats_median_with_supported_holdout_improvement") == 0);
  baselines[SM_BASELINE_MEDIAN].ordinal_log_loss = 0.7;
  sm_decide_model_promotion(
      &candidate, present, baselines, 20, 12, 8, 1, 1, 1, interval, &decision);
  assert(strcmp(decision.decision, "REJECT") == 0);
  assert(strcmp(decision.reason, "not_better_than_median") == 0);
  sm_decide_model_promotion(
      &candidate, present, baselines, 11, 12, 8, 1, 1, 1, interval, &decision);
  assert(strcmp(decision.decision, "INCONCLUSIVE") == 0);
  assert(strcmp(decision.reason, "insufficient_evidence_or_unstable_parameters") == 0);
}

static void test_personal_fit_batch(void) {
  fill_observations(50);
  SmPersonalFitRequest request = {0};
  request.fit = request_for(50, 0, 2);
  SmHabitFitWorkspace *workspace = sm_workspace_create(50);
  SmHabitFitWorkspace *repeat_workspace = sm_workspace_create(50);
  SmPersonalFitBatch batch = {0};
  SmPersonalFitBatch repeat = {0};
  SmError error = {0};
  assert(workspace != NULL && repeat_workspace != NULL);
  assert(sm_personal_fit_batch(&request, &batch, workspace, &error) == SM_OK);
  assert(batch.fit.fitted == 1);
  assert(batch.can_propose == 1);
  assert(batch.training_summary.observation_days == 35);
  assert(batch.evaluation.holdout_count == 15);
  assert(batch.evaluation.prediction_count == 15);
  assert(batch.evaluation.candidate_present == 1);
  assert(batch.evaluation.baseline_predictions_present == 1);
  assert(batch.evaluation.baseline_prediction_present[SM_BASELINE_MATH] == 0);
  for (size_t index = 0; index < batch.evaluation.prediction_count; index++) {
    double total = 0.0;
    for (size_t level = 0; level < 5; level++) {
      const double probability = batch.evaluation.predictions[index].probabilities[level];
      assert(isfinite(probability) && probability >= 0.0 && probability <= 1.0);
      total += probability;
    }
    assert_close(total, 1.0);
  }
  request.fit.max_threads = 1;
  assert(sm_personal_fit_batch(&request, &repeat, repeat_workspace, &error) == SM_OK);
  assert_results_equal(batch.fit, repeat.fit);
  assert_parameters_equal(batch.evaluation.parameters, repeat.evaluation.parameters);
  assert_close(
      batch.evaluation.candidate.ordinal_log_loss,
      repeat.evaluation.candidate.ordinal_log_loss);
  assert(strcmp(batch.evaluation.validation.decision, repeat.evaluation.validation.decision) == 0);
  assert(strcmp(batch.evaluation.validation.reason, repeat.evaluation.validation.reason) == 0);
  for (size_t index = 0; index < 15; index++) {
    for (size_t level = 0; level < 5; level++) {
      assert(
          batch.evaluation.predictions[index].probabilities[level] ==
          repeat.evaluation.predictions[index].probabilities[level]);
      for (size_t baseline = 0; baseline < SM_BASELINE_COUNT; baseline++) {
        if (batch.evaluation.baseline_prediction_present[baseline]) {
          assert(
              batch.evaluation.baseline_predictions[baseline][index].probabilities[level] ==
              repeat.evaluation.baseline_predictions[baseline][index].probabilities[level]);
        }
      }
    }
  }

  request.has_tested_through = 1;
  request.tested_through = observations[49].at_ms;
  assert(sm_personal_fit_batch(&request, &batch, workspace, &error) == SM_OK);
  assert(batch.evaluation.holdout_count == 0);
  assert(batch.evaluation.candidate_present == 0);
  assert(batch.evaluation.baseline_predictions_present == 0);
  assert(strcmp(batch.evaluation.validation.decision, "INCONCLUSIVE") == 0);
  assert(strcmp(batch.evaluation.validation.reason, "no_unused_holdout") == 0);

  request.has_tested_through = 0;
  request.has_proposal = 1;
  request.proposal_key_count = 1;
  request.proposal_keys[0] = 0;
  request.proposal_present[0] = 1;
  request.proposal[0] = 0.5;
  assert(sm_personal_fit_batch(&request, &batch, workspace, &error) == SM_INVALID_ARGUMENT);
  assert(strcmp(error.message, "invalid AI habit rate proposal") == 0);
  sm_workspace_destroy(workspace);
  sm_workspace_destroy(repeat_workspace);
}

static void test_grm_tail_symmetry(void) {
  SmHabitParameters p = sm_habit_default_parameters();
  p.discrimination = 1.0;
  for (int level = 0; level < 5; level++) {
    const double left = sm_grm_probability(level, 40.0, &p);
    const double right = sm_grm_probability(4 - level, -40.0, &p);
    assert(left > 0 && fabs(left / right - 1.0) < 1e-12);
  }
  p.thresholds[0] = 0.0;
  p.thresholds[1] = 1e-18;
  assert_close(sm_grm_probability(1, 0.0, &p) / 2.5e-19, 1.0);
}

static void test_exact_training_boundary(void) {
  fill_observations(90);
  SmPersonalFitRequest request = {0};
  request.fit = request_for(90, 0, 1);
  SmHabitFitWorkspace *workspace = sm_workspace_create(90);
  SmPersonalFitBatch batch = {0};
  SmError error = {0};
  assert(workspace != NULL);
  assert(sm_personal_fit_batch(&request, &batch, workspace, &error) == SM_OK);
  assert(batch.training_summary.observation_days == 63);
  assert(batch.evaluation.holdout_count == 27);
  sm_workspace_destroy(workspace);
}

static void test_personal_fit_protocol(void) {
  const char *text =
      "{\"protocolVersion\":1,\"requestId\":77,\"operation\":\"personal-fit\",\"request\":{"
      "\"observations\":[],\"prior\":{\"alpha\":0.1,\"beta\":0.08,\"rho\":0.12,"
      "\"hMin\":0,\"hMax\":4,\"q\":0.02,\"discrimination\":1.2,"
      "\"thresholds\":[-1.5,-0.5,0.5,1.5]},\"incumbent\":{\"alpha\":0.1,\"beta\":0.08,"
      "\"rho\":0.12,\"hMin\":0,\"hMax\":4,\"q\":0.02,\"discrimination\":1.2,"
      "\"thresholds\":[-1.5,-0.5,0.5,1.5]},\"fineGrid\":false,\"maxThreads\":1,"
      "\"testedThrough\":null,\"proposal\":{}}}";
  SmProtocolRequest request;
  SmError error = {0};
  assert(sm_protocol_parse_request(text, strlen(text), &request, &error) == SM_OK);
  assert(request.request_id == 77);
  assert(request.operation == 2);
  assert(request.fit.observation_count == 0);
}

static void no_op_task(size_t index, void *context) {
  (void)index;
  (void)context;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--runtime-wait-failure") == 0) {
    sm_runtime_test_fail_wait_once();
    const SmStatus status = sm_runtime_map(0, 2, no_op_task, NULL, 2);
    return status == SM_RUNTIME_FAILURE ? 99 : 98;
  }
  if (argc != 1) return 64;
  assert(strcmp(sm_habit_fit_engine_version(), "stepmark-habit-fit-c17-v1") == 0);
  test_workloads_grids_and_threads();
  test_validation_and_chronology();
  test_custom_prior_and_incumbent();
  test_allocation_failure();
  test_successful_allocation_ownership();
  test_monotonic_runtime_clock();
  test_independent_workspaces_in_parallel();
  test_protocol_response_validation();
  test_validation_metrics_and_bootstrap();
  test_personal_fit_batch();
  test_exact_training_boundary();
  test_grm_tail_symmetry();
  test_personal_fit_protocol();
  puts("C17 habit-fit tests passed");
  return 0;
}
