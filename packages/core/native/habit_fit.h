#ifndef STEPMARK_HABIT_FIT_INTERNAL_H
#define STEPMARK_HABIT_FIT_INTERNAL_H

#include "stepmark_habit_fit.h"

#define SM_STATE_GRID 81u
#define SM_RATE_GRID 14u
#define SM_RATE_COUNT 3u
#define SM_MAX_CANDIDATES (SM_RATE_GRID * SM_RATE_GRID * SM_RATE_GRID)

double sm_grm_probability(int level, double theta, const SmHabitParameters *parameters);

typedef struct {
  double at_ms;
  int level;
  int transition;
  int64_t day;
} SmHabitRow;

struct SmHabitFitWorkspace {
  SmAllocator allocator;
  size_t allocation_size;
  size_t observation_capacity;
  double state_grid[SM_STATE_GRID];
  double grm_log_likelihood[5][SM_STATE_GRID];
  SmHabitParameters candidates[SM_MAX_CANDIDATES];
  double scores[SM_MAX_CANDIDATES];
  double weights[SM_MAX_CANDIDATES];
  SmHabitRow rows[];
};

#endif
