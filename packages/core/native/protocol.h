#ifndef STEPMARK_NATIVE_PROTOCOL_H
#define STEPMARK_NATIVE_PROTOCOL_H

#include "stepmark_habit_fit.h"
#include "fit_batch.h"

#include <stdio.h>

#define SM_PROTOCOL_MAX_FRAME (8u * 1024u * 1024u)

typedef enum {
  SM_OPERATION_DESCRIBE = 0,
  SM_OPERATION_FIT = 1,
  SM_OPERATION_PERSONAL_FIT = 2
} SmOperation;

typedef struct {
  uint64_t request_id;
  SmOperation operation;
  SmHabitObservation observations[SM_HABIT_MAX_OBSERVATIONS];
  SmHabitFitRequest fit;
  int has_tested_through;
  int64_t tested_through;
  int has_proposal;
  int proposal_present[3];
  int proposal_keys[3];
  size_t proposal_key_count;
  double proposal[3];
} SmProtocolRequest;

SmStatus sm_protocol_parse_request(
    const char *text,
    size_t length,
    SmProtocolRequest *request,
    SmError *error);
int sm_protocol_write_describe(FILE *output, uint64_t request_id);
int sm_protocol_write_fit(
    FILE *output,
    uint64_t request_id,
    const SmHabitFitResult *result,
    double elapsed_ms);
int sm_protocol_write_personal_fit(
    FILE *output,
    uint64_t request_id,
    const SmPersonalFitBatch *result,
    double elapsed_ms);
int sm_protocol_write_error(
    FILE *output,
    uint64_t request_id,
    SmStatus status,
    const char *message);

#endif
