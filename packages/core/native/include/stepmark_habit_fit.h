#ifndef STEPMARK_HABIT_FIT_H
#define STEPMARK_HABIT_FIT_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SM_HABIT_MAX_OBSERVATIONS 500u
#define SM_HABIT_MAX_THREADS 8u
#define SM_HABIT_PROTOCOL_VERSION 1

typedef enum {
  SM_OK = 0,
  SM_INVALID_ARGUMENT = 1,
  SM_OUT_OF_MEMORY = 2,
  SM_RUNTIME_FAILURE = 3
} SmStatus;

typedef enum {
  SM_TRANSITION_NONE = 0,
  SM_TRANSITION_REINFORCEMENT = 1,
  SM_TRANSITION_DECLINE = 2,
  SM_TRANSITION_RECOVERY = 3
} SmHabitTransition;

typedef struct {
  int64_t at_ms;
  int level; /* -1 denotes an explicit missing ordinal observation. */
  SmHabitTransition transition;
} SmHabitObservation;

typedef struct {
  double alpha;
  double beta;
  double rho;
  double h_min;
  double h_max;
  double q;
  double discrimination;
  double thresholds[4];
} SmHabitParameters;

typedef struct {
  int fitted;
  SmHabitParameters parameters;
  double posterior_sd[3];
  int fitted_keys[3];
  size_t fitted_key_count;
  size_t evidence_count;
  size_t distinct_days;
  uint64_t iterations;
} SmHabitFitResult;

typedef struct SmHabitFitWorkspace SmHabitFitWorkspace;

typedef struct {
  SmStatus code;
  char message[160];
} SmError;

typedef void *(*SmAllocate)(size_t size, void *context);
typedef void (*SmDeallocate)(void *pointer, size_t size, void *context);

/* Deallocation receives the exact allocation size and original context. */
typedef struct {
  SmAllocate allocate;
  SmDeallocate deallocate;
  void *context;
} SmAllocator;

typedef struct {
  const SmHabitObservation *observations;
  size_t observation_count;
  SmHabitParameters prior;
  SmHabitParameters incumbent;
  int fine_grid;
  size_t max_threads;
} SmHabitFitRequest;

SmHabitParameters sm_habit_default_parameters(void);
const char *sm_habit_fit_engine_version(void);

/* Results are caller-owned; each workspace is serially reusable, not concurrent. */
SmHabitFitWorkspace *sm_workspace_create(size_t observation_capacity);
SmHabitFitWorkspace *sm_workspace_create_with_allocator(
    size_t observation_capacity, const SmAllocator *allocator);
void sm_workspace_destroy(SmHabitFitWorkspace *workspace);

SmStatus sm_habit_fit(
    const SmHabitFitRequest *request,
    SmHabitFitResult *result,
    SmHabitFitWorkspace *workspace,
    SmError *error);

#ifdef __cplusplus
}
#endif

#endif
