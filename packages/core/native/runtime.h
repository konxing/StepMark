#ifndef STEPMARK_NATIVE_RUNTIME_H
#define STEPMARK_NATIVE_RUNTIME_H

#include "stepmark_habit_fit.h"

typedef void (*SmRuntimeCallback)(size_t index, void *context);

/* Wait/join failure aborts; isolate this runtime in a native child process. */
SmStatus sm_runtime_map(
    size_t begin,
    size_t end,
    SmRuntimeCallback callback,
    void *context,
    size_t max_threads);
const char *sm_runtime_name(void);
double sm_runtime_monotonic_ms(void);

#ifdef SM_RUNTIME_TESTING
void sm_runtime_test_fail_wait_once(void);
#endif

#endif
