#include "protocol.h"
#include "runtime.h"

#include <stdio.h>
#include <stdlib.h>

typedef enum {
  SM_FRAME_OK = 0,
  SM_FRAME_EOF = 1,
  SM_FRAME_TOO_LARGE = 2,
  SM_FRAME_OUT_OF_MEMORY = 3
} SmFrameStatus;

static SmFrameStatus sm_read_frame(char **buffer, size_t *capacity, size_t *length) {
  *length = 0;
  for (;;) {
    const int value = fgetc(stdin);
    if (value == EOF) return *length == 0 ? SM_FRAME_EOF : SM_FRAME_OK;
    if (value == '\n') {
      (*buffer)[*length] = '\0';
      return SM_FRAME_OK;
    }
    if (*length >= SM_PROTOCOL_MAX_FRAME) {
      while (value != '\n' && value != EOF) {
        const int drained = fgetc(stdin);
        if (drained == '\n' || drained == EOF) break;
      }
      return SM_FRAME_TOO_LARGE;
    }
    if (*length + 1 >= *capacity) {
      size_t next = *capacity * 2;
      if (next > SM_PROTOCOL_MAX_FRAME + 1u) next = SM_PROTOCOL_MAX_FRAME + 1u;
      char *grown = (char *)realloc(*buffer, next);
      if (grown == NULL) return SM_FRAME_OUT_OF_MEMORY;
      *buffer = grown;
      *capacity = next;
    }
    (*buffer)[(*length)++] = (char)value;
  }
}

int main(int argc, char **argv) {
  (void)argv;
  if (argc != 1) {
    fputs("stepmark-habit-fit-c17-v1 reads versioned JSON Lines on stdin\n", stderr);
    return 64;
  }
  size_t capacity = 4096;
  char *buffer = (char *)malloc(capacity);
  SmProtocolRequest *request = (SmProtocolRequest *)malloc(sizeof(SmProtocolRequest));
  SmHabitFitWorkspace *workspace = sm_workspace_create(SM_HABIT_MAX_OBSERVATIONS);
  if (buffer == NULL || request == NULL || workspace == NULL) {
    fputs("native startup allocation failed\n", stderr);
    free(buffer);
    free(request);
    sm_workspace_destroy(workspace);
    return 2;
  }

  int exit_status = 0;
  for (;;) {
    size_t length = 0;
    const SmFrameStatus frame = sm_read_frame(&buffer, &capacity, &length);
    if (frame == SM_FRAME_EOF) break;
    if (frame == SM_FRAME_OUT_OF_MEMORY) {
      fputs("native frame allocation failed\n", stderr);
      exit_status = 2;
      break;
    }
    if (frame == SM_FRAME_TOO_LARGE) {
      if (!sm_protocol_write_error(stdout, 0, SM_INVALID_ARGUMENT, "protocol frame exceeds 8 MiB")) {
        exit_status = 2;
        break;
      }
      fflush(stdout);
      continue;
    }

    SmError error = {0};
    const SmStatus parsed = sm_protocol_parse_request(buffer, length, request, &error);
    if (parsed != SM_OK) {
      if (!sm_protocol_write_error(stdout, 0, parsed, error.message)) {
        exit_status = 2;
        break;
      }
    } else if (request->operation == SM_OPERATION_DESCRIBE) {
      if (!sm_protocol_write_describe(stdout, request->request_id)) {
        exit_status = 2;
        break;
      }
    } else if (request->operation == SM_OPERATION_FIT) {
      SmHabitFitResult result = {0};
      const double started = sm_runtime_monotonic_ms();
      const SmStatus status = sm_habit_fit(&request->fit, &result, workspace, &error);
      const double elapsed = sm_runtime_monotonic_ms() - started;
      if (status != SM_OK) {
        if (!sm_protocol_write_error(stdout, request->request_id, status, error.message)) {
          exit_status = 2;
          break;
        }
      } else if (!sm_protocol_write_fit(stdout, request->request_id, &result, elapsed)) {
        if (!sm_protocol_write_error(
                stdout, request->request_id, SM_RUNTIME_FAILURE, "invalid native fit response")) {
          exit_status = 2;
          break;
        }
      }
    } else {
      SmPersonalFitBatch *batch = (SmPersonalFitBatch *)malloc(sizeof(SmPersonalFitBatch));
      if (batch == NULL) {
        if (!sm_protocol_write_error(
                stdout, request->request_id, SM_OUT_OF_MEMORY, "personal-fit allocation failed")) {
          exit_status = 2;
          break;
        }
      } else {
        SmPersonalFitRequest personal = {0};
        personal.fit = request->fit;
        personal.has_tested_through = request->has_tested_through;
        personal.tested_through = request->tested_through;
        personal.has_proposal = request->has_proposal;
        personal.proposal_key_count = request->proposal_key_count;
        for (size_t index = 0; index < request->proposal_key_count; index++) {
          personal.proposal_keys[index] = request->proposal_keys[index];
        }
        for (size_t key = 0; key < 3; key++) {
          personal.proposal_present[key] = request->proposal_present[key];
          personal.proposal[key] = request->proposal[key];
        }
        const double started = sm_runtime_monotonic_ms();
        const SmStatus status = sm_personal_fit_batch(&personal, batch, workspace, &error);
        const double elapsed = sm_runtime_monotonic_ms() - started;
        if (status != SM_OK) {
          if (!sm_protocol_write_error(stdout, request->request_id, status, error.message)) {
            free(batch);
            exit_status = 2;
            break;
          }
        } else if (!sm_protocol_write_personal_fit(stdout, request->request_id, batch, elapsed)) {
          if (!sm_protocol_write_error(
                  stdout, request->request_id, SM_RUNTIME_FAILURE,
                  "invalid native personal-fit response")) {
            free(batch);
            exit_status = 2;
            break;
          }
        }
        free(batch);
      }
    }
    if (fflush(stdout) != 0) {
      exit_status = 2;
      break;
    }
  }

  free(buffer);
  free(request);
  sm_workspace_destroy(workspace);
  return exit_status;
}
