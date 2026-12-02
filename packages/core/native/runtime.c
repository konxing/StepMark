#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif

#include "runtime.h"

#include <stddef.h>
#include <stdlib.h>

#ifndef _WIN32
#include <pthread.h>
#include <time.h>
#endif

typedef struct {
  size_t begin;
  size_t end;
  size_t step;
  SmRuntimeCallback callback;
  void *context;
} SmRuntimeWorker;

static void sm_run_worker(SmRuntimeWorker *worker) {
  for (size_t index = worker->begin; index < worker->end; index += worker->step) {
    worker->callback(index, worker->context);
  }
}

#ifdef _WIN32
#include <windows.h>

#ifdef SM_RUNTIME_TESTING
static int sm_test_wait_failures;
void sm_runtime_test_fail_wait_once(void) { sm_test_wait_failures = 1; }
static DWORD sm_wait_for_workers(DWORD count, HANDLE *handles) {
  if (sm_test_wait_failures > 0) {
    sm_test_wait_failures--;
    return WAIT_FAILED;
  }
  return WaitForMultipleObjects(count, handles, TRUE, INFINITE);
}
#else
#define sm_wait_for_workers(count, handles) WaitForMultipleObjects((count), (handles), TRUE, INFINITE)
#endif

static DWORD WINAPI sm_windows_worker(LPVOID context) {
  sm_run_worker((SmRuntimeWorker *)context);
  return 0;
}

const char *sm_runtime_name(void) { return "windows"; }

double sm_runtime_monotonic_ms(void) {
  LARGE_INTEGER frequency;
  LARGE_INTEGER counter;
  if (!QueryPerformanceFrequency(&frequency) || !QueryPerformanceCounter(&counter)) return -1.0;
  return (double)counter.QuadPart * 1000.0 / (double)frequency.QuadPart;
}

SmStatus sm_runtime_map(
    size_t begin,
    size_t end,
    SmRuntimeCallback callback,
    void *context,
    size_t max_threads) {
  if (callback == NULL || end < begin || max_threads == 0 || max_threads > SM_HABIT_MAX_THREADS) {
    return SM_INVALID_ARGUMENT;
  }
  const size_t count = end - begin;
  if (count == 0) return SM_OK;
  const size_t worker_count = count < max_threads ? count : max_threads;
  SmRuntimeWorker workers[SM_HABIT_MAX_THREADS];
  HANDLE handles[SM_HABIT_MAX_THREADS];
  for (size_t index = 0; index < worker_count; index++) {
    workers[index].begin = begin + index;
    workers[index].end = end;
    workers[index].step = worker_count;
    workers[index].callback = callback;
    workers[index].context = context;
  }
  if (worker_count == 1) {
    sm_run_worker(&workers[0]);
    return SM_OK;
  }
  size_t created = 0;
  SmStatus status = SM_OK;
  for (size_t index = 1; index < worker_count; index++) {
    HANDLE handle = CreateThread(NULL, 0, sm_windows_worker, &workers[index], 0, NULL);
    if (handle == NULL) {
      status = SM_RUNTIME_FAILURE;
      break;
    }
    handles[created++] = handle;
  }
  sm_run_worker(&workers[0]);
  if (created > 0) {
    if (sm_wait_for_workers((DWORD)created, handles) == WAIT_FAILED) {
      abort();
    }
    for (size_t index = 0; index < created; index++) CloseHandle(handles[index]);
  }
  return status;
}
#else

#ifdef SM_RUNTIME_TESTING
#include <errno.h>
static int sm_test_wait_failures;
void sm_runtime_test_fail_wait_once(void) { sm_test_wait_failures = 1; }
static int sm_join_worker(pthread_t thread) {
  if (sm_test_wait_failures > 0) {
    sm_test_wait_failures--;
    return ESRCH;
  }
  return pthread_join(thread, NULL);
}
#else
#define sm_join_worker(thread) pthread_join((thread), NULL)
#endif

static void *sm_posix_worker(void *context) {
  sm_run_worker((SmRuntimeWorker *)context);
  return NULL;
}

const char *sm_runtime_name(void) { return "pthread"; }

double sm_runtime_monotonic_ms(void) {
  struct timespec time;
  if (clock_gettime(CLOCK_MONOTONIC, &time) != 0) return -1.0;
  return (double)time.tv_sec * 1000.0 + (double)time.tv_nsec / 1e6;
}

SmStatus sm_runtime_map(
    size_t begin,
    size_t end,
    SmRuntimeCallback callback,
    void *context,
    size_t max_threads) {
  if (callback == NULL || end < begin || max_threads == 0 || max_threads > SM_HABIT_MAX_THREADS) {
    return SM_INVALID_ARGUMENT;
  }
  const size_t count = end - begin;
  if (count == 0) return SM_OK;
  const size_t worker_count = count < max_threads ? count : max_threads;
  SmRuntimeWorker workers[SM_HABIT_MAX_THREADS];
  pthread_t threads[SM_HABIT_MAX_THREADS];
  for (size_t index = 0; index < worker_count; index++) {
    workers[index].begin = begin + index;
    workers[index].end = end;
    workers[index].step = worker_count;
    workers[index].callback = callback;
    workers[index].context = context;
  }
  if (worker_count == 1) {
    sm_run_worker(&workers[0]);
    return SM_OK;
  }
  size_t created = 0;
  SmStatus status = SM_OK;
  for (size_t index = 1; index < worker_count; index++) {
    if (pthread_create(&threads[created], NULL, sm_posix_worker, &workers[index]) != 0) {
      status = SM_RUNTIME_FAILURE;
      break;
    }
    created++;
  }
  sm_run_worker(&workers[0]);
  for (size_t index = 0; index < created; index++) {
    if (sm_join_worker(threads[index]) != 0) abort();
  }
  return status;
}
#endif
