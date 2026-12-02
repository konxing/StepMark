#include "protocol.h"
#include "runtime.h"

#include <inttypes.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SM_MAX_SAFE_INTEGER INT64_C(9007199254740991)
#define SM_MAX_DATE_MS INT64_C(8640000000000000)

typedef struct {
  const char *text;
  size_t length;
  size_t position;
  SmError *error;
} SmParser;

static int sm_parser_fail(SmParser *parser, const char *message) {
  if (parser->error != NULL) {
    parser->error->code = SM_INVALID_ARGUMENT;
    snprintf(parser->error->message, sizeof(parser->error->message), "%s", message);
  }
  return 0;
}

static void sm_skip_space(SmParser *parser) {
  while (parser->position < parser->length) {
    const char value = parser->text[parser->position];
    if (value != ' ' && value != '\t' && value != '\r' && value != '\n') break;
    parser->position++;
  }
}

static int sm_consume(SmParser *parser, char expected) {
  sm_skip_space(parser);
  if (parser->position >= parser->length || parser->text[parser->position] != expected) return 0;
  parser->position++;
  return 1;
}

static int sm_expect(SmParser *parser, char expected) {
  if (!sm_consume(parser, expected)) return sm_parser_fail(parser, "invalid JSON punctuation");
  return 1;
}

static int sm_hex_value(char value) {
  if (value >= '0' && value <= '9') return value - '0';
  if (value >= 'a' && value <= 'f') return value - 'a' + 10;
  if (value >= 'A' && value <= 'F') return value - 'A' + 10;
  return -1;
}

static int sm_parse_string(SmParser *parser, char *output, size_t capacity) {
  sm_skip_space(parser);
  if (parser->position >= parser->length || parser->text[parser->position++] != '"') {
    return sm_parser_fail(parser, "expected JSON string");
  }
  size_t count = 0;
  while (parser->position < parser->length) {
    const unsigned char value = (unsigned char)parser->text[parser->position++];
    if (value == '"') {
      if (capacity == 0 || count >= capacity) return sm_parser_fail(parser, "string buffer too small");
      output[count] = '\0';
      return 1;
    }
    if (value < 0x20 || value >= 0x80) return sm_parser_fail(parser, "non-ASCII protocol string");
    char decoded = (char)value;
    if (value == '\\') {
      if (parser->position >= parser->length) return sm_parser_fail(parser, "invalid string escape");
      const char escaped = parser->text[parser->position++];
      switch (escaped) {
        case '"': decoded = '"'; break;
        case '\\': decoded = '\\'; break;
        case '/': decoded = '/'; break;
        case 'b': decoded = '\b'; break;
        case 'f': decoded = '\f'; break;
        case 'n': decoded = '\n'; break;
        case 'r': decoded = '\r'; break;
        case 't': decoded = '\t'; break;
        case 'u': {
          if (parser->length - parser->position < 4) {
            return sm_parser_fail(parser, "short Unicode escape");
          }
          int codepoint = 0;
          for (size_t index = 0; index < 4; index++) {
            const int digit = sm_hex_value(parser->text[parser->position++]);
            if (digit < 0) return sm_parser_fail(parser, "invalid Unicode escape");
            codepoint = codepoint * 16 + digit;
          }
          if (codepoint == 0 || codepoint > 0x7f) {
            return sm_parser_fail(parser, "non-ASCII protocol string");
          }
          decoded = (char)codepoint;
          break;
        }
        default: return sm_parser_fail(parser, "unknown string escape");
      }
    }
    if (decoded == '\0' || count + 1 >= capacity) {
      return sm_parser_fail(parser, "protocol string too long");
    }
    output[count++] = decoded;
  }
  return sm_parser_fail(parser, "unterminated JSON string");
}

static int sm_parse_number(SmParser *parser, double *output) {
  sm_skip_space(parser);
  const size_t start = parser->position;
  if (parser->position < parser->length && parser->text[parser->position] == '-') {
    parser->position++;
  }
  if (parser->position >= parser->length) return sm_parser_fail(parser, "invalid JSON number");
  if (parser->text[parser->position] == '0') {
    parser->position++;
    if (parser->position < parser->length && parser->text[parser->position] >= '0' &&
        parser->text[parser->position] <= '9') {
      return sm_parser_fail(parser, "leading-zero JSON number");
    }
  } else {
    if (parser->text[parser->position] < '1' || parser->text[parser->position] > '9') {
      return sm_parser_fail(parser, "invalid JSON number");
    }
    while (parser->position < parser->length && parser->text[parser->position] >= '0' &&
           parser->text[parser->position] <= '9') {
      parser->position++;
    }
  }
  if (parser->position < parser->length && parser->text[parser->position] == '.') {
    parser->position++;
    if (parser->position >= parser->length || parser->text[parser->position] < '0' ||
        parser->text[parser->position] > '9') {
      return sm_parser_fail(parser, "invalid JSON fraction");
    }
    while (parser->position < parser->length && parser->text[parser->position] >= '0' &&
           parser->text[parser->position] <= '9') {
      parser->position++;
    }
  }
  if (parser->position < parser->length &&
      (parser->text[parser->position] == 'e' || parser->text[parser->position] == 'E')) {
    parser->position++;
    if (parser->position < parser->length &&
        (parser->text[parser->position] == '+' || parser->text[parser->position] == '-')) {
      parser->position++;
    }
    if (parser->position >= parser->length || parser->text[parser->position] < '0' ||
        parser->text[parser->position] > '9') {
      return sm_parser_fail(parser, "invalid JSON exponent");
    }
    while (parser->position < parser->length && parser->text[parser->position] >= '0' &&
           parser->text[parser->position] <= '9') {
      parser->position++;
    }
  }
  const size_t count = parser->position - start;
  if (count == 0 || count >= 128) return sm_parser_fail(parser, "JSON number too long");
  char buffer[128];
  memcpy(buffer, parser->text + start, count);
  buffer[count] = '\0';
  char *end = NULL;
  const double value = strtod(buffer, &end);
  if (end != buffer + count || !isfinite(value)) {
    return sm_parser_fail(parser, "non-finite JSON number");
  }
  *output = value;
  return 1;
}

static int sm_parse_integer(
    SmParser *parser, int64_t minimum, int64_t maximum, int64_t *output) {
  double value = 0.0;
  if (!sm_parse_number(parser, &value)) return 0;
  if (value < (double)minimum || value > (double)maximum || trunc(value) != value) {
    return sm_parser_fail(parser, "invalid safe integer");
  }
  *output = (int64_t)value;
  return 1;
}

static int sm_parse_nullable_timestamp(
    SmParser *parser, int *has_value, int64_t *output) {
  sm_skip_space(parser);
  if (parser->length - parser->position >= 4 &&
      memcmp(parser->text + parser->position, "null", 4) == 0) {
    parser->position += 4;
    *has_value = 0;
    *output = 0;
    return 1;
  }
  if (!sm_parse_integer(parser, 0, SM_MAX_DATE_MS, output)) return 0;
  *has_value = 1;
  return 1;
}

static int sm_parse_boolean(SmParser *parser, int *output) {
  sm_skip_space(parser);
  if (parser->length - parser->position >= 4 &&
      memcmp(parser->text + parser->position, "true", 4) == 0) {
    parser->position += 4;
    *output = 1;
    return 1;
  }
  if (parser->length - parser->position >= 5 &&
      memcmp(parser->text + parser->position, "false", 5) == 0) {
    parser->position += 5;
    *output = 0;
    return 1;
  }
  return sm_parser_fail(parser, "expected JSON boolean");
}

static int sm_parse_thresholds(SmParser *parser, double thresholds[4]) {
  if (!sm_expect(parser, '[')) return 0;
  for (size_t index = 0; index < 4; index++) {
    if (index > 0 && !sm_expect(parser, ',')) return 0;
    if (!sm_parse_number(parser, &thresholds[index])) return 0;
  }
  if (!sm_expect(parser, ']')) return sm_parser_fail(parser, "thresholds must contain four numbers");
  return 1;
}

static int sm_parse_parameters(SmParser *parser, SmHabitParameters *parameters) {
  if (!sm_expect(parser, '{')) return 0;
  unsigned fields = 0;
  sm_skip_space(parser);
  if (sm_consume(parser, '}')) return sm_parser_fail(parser, "empty parameters");
  while (parser->position < parser->length) {
    char key[32];
    if (!sm_parse_string(parser, key, sizeof(key)) || !sm_expect(parser, ':')) return 0;
    unsigned bit = 0;
    if (strcmp(key, "alpha") == 0) {
      bit = 1u << 0;
      if (!sm_parse_number(parser, &parameters->alpha)) return 0;
    } else if (strcmp(key, "beta") == 0) {
      bit = 1u << 1;
      if (!sm_parse_number(parser, &parameters->beta)) return 0;
    } else if (strcmp(key, "rho") == 0) {
      bit = 1u << 2;
      if (!sm_parse_number(parser, &parameters->rho)) return 0;
    } else if (strcmp(key, "hMin") == 0) {
      bit = 1u << 3;
      if (!sm_parse_number(parser, &parameters->h_min)) return 0;
    } else if (strcmp(key, "hMax") == 0) {
      bit = 1u << 4;
      if (!sm_parse_number(parser, &parameters->h_max)) return 0;
    } else if (strcmp(key, "q") == 0) {
      bit = 1u << 5;
      if (!sm_parse_number(parser, &parameters->q)) return 0;
    } else if (strcmp(key, "discrimination") == 0) {
      bit = 1u << 6;
      if (!sm_parse_number(parser, &parameters->discrimination)) return 0;
    } else if (strcmp(key, "thresholds") == 0) {
      bit = 1u << 7;
      if (!sm_parse_thresholds(parser, parameters->thresholds)) return 0;
    } else {
      return sm_parser_fail(parser, "unknown parameter field");
    }
    if ((fields & bit) != 0) return sm_parser_fail(parser, "duplicate parameter field");
    fields |= bit;
    sm_skip_space(parser);
    if (sm_consume(parser, '}')) break;
    if (!sm_expect(parser, ',')) return 0;
  }
  if (fields != 255u) return sm_parser_fail(parser, "missing parameter field");
  return 1;
}

static int sm_parse_observation(SmParser *parser, SmHabitObservation *observation) {
  if (!sm_expect(parser, '{')) return 0;
  observation->level = -1;
  unsigned fields = 0;
  sm_skip_space(parser);
  if (sm_consume(parser, '}')) return sm_parser_fail(parser, "empty observation");
  while (parser->position < parser->length) {
    char key[24];
    if (!sm_parse_string(parser, key, sizeof(key)) || !sm_expect(parser, ':')) return 0;
    if (strcmp(key, "atMs") == 0) {
      if ((fields & 1u) != 0 || !sm_parse_integer(parser, 0, SM_MAX_DATE_MS, &observation->at_ms)) {
        return sm_parser_fail(parser, "invalid or duplicate atMs");
      }
      fields |= 1u;
    } else if (strcmp(key, "level") == 0) {
      int64_t level = -1;
      if ((fields & 2u) != 0 || !sm_parse_integer(parser, -1, 4, &level)) {
        return sm_parser_fail(parser, "invalid or duplicate level");
      }
      observation->level = (int)level;
      fields |= 2u;
    } else if (strcmp(key, "transition") == 0) {
      char transition[24];
      if ((fields & 4u) != 0 || !sm_parse_string(parser, transition, sizeof(transition))) {
        return sm_parser_fail(parser, "invalid or duplicate transition");
      }
      if (strcmp(transition, "none") == 0) observation->transition = SM_TRANSITION_NONE;
      else if (strcmp(transition, "reinforcement") == 0) {
        observation->transition = SM_TRANSITION_REINFORCEMENT;
      } else if (strcmp(transition, "decline") == 0) observation->transition = SM_TRANSITION_DECLINE;
      else if (strcmp(transition, "recovery") == 0) observation->transition = SM_TRANSITION_RECOVERY;
      else return sm_parser_fail(parser, "unknown habit transition");
      fields |= 4u;
    } else {
      return sm_parser_fail(parser, "unknown observation field");
    }
    sm_skip_space(parser);
    if (sm_consume(parser, '}')) break;
    if (!sm_expect(parser, ',')) return 0;
  }
  if (fields != 5u && fields != 7u) return sm_parser_fail(parser, "missing observation field");
  return 1;
}

static int sm_parse_observations(SmParser *parser, SmProtocolRequest *request) {
  if (!sm_expect(parser, '[')) return 0;
  size_t count = 0;
  sm_skip_space(parser);
  if (sm_consume(parser, ']')) {
    request->fit.observation_count = 0;
    return 1;
  }
  while (parser->position < parser->length) {
    if (count >= SM_HABIT_MAX_OBSERVATIONS) {
      return sm_parser_fail(parser, "too many observations");
    }
    if (!sm_parse_observation(parser, &request->observations[count++])) return 0;
    sm_skip_space(parser);
    if (sm_consume(parser, ']')) break;
    if (!sm_expect(parser, ',')) return 0;
  }
  request->fit.observation_count = count;
  return 1;
}

static int sm_parse_proposal(SmParser *parser, SmProtocolRequest *request) {
  if (!sm_expect(parser, '{')) return 0;
  request->has_proposal = 1;
  sm_skip_space(parser);
  if (sm_consume(parser, '}')) return 1;
  while (parser->position < parser->length) {
    char key[16];
    if (!sm_parse_string(parser, key, sizeof(key)) || !sm_expect(parser, ':')) return 0;
    const int rate = strcmp(key, "alpha") == 0 ? 0
                     : strcmp(key, "beta") == 0 ? 1
                     : strcmp(key, "rho") == 0 ? 2 : -1;
    if (rate < 0) return sm_parser_fail(parser, "unknown proposal field");
    if (request->proposal_present[rate]) {
      return sm_parser_fail(parser, "duplicate proposal field");
    }
    if (request->proposal_key_count >= 3 ||
        !sm_parse_number(parser, &request->proposal[rate])) {
      return sm_parser_fail(parser, "invalid proposal value");
    }
    request->proposal_present[rate] = 1;
    request->proposal_keys[request->proposal_key_count++] = rate;
    sm_skip_space(parser);
    if (sm_consume(parser, '}')) break;
    if (!sm_expect(parser, ',')) return 0;
  }
  return 1;
}

static int sm_parse_fit(
    SmParser *parser, SmProtocolRequest *request, unsigned *parsed_fields) {
  if (!sm_expect(parser, '{')) return 0;
  unsigned fields = 0;
  sm_skip_space(parser);
  if (sm_consume(parser, '}')) return sm_parser_fail(parser, "empty fit request");
  while (parser->position < parser->length) {
    char key[32];
    if (!sm_parse_string(parser, key, sizeof(key)) || !sm_expect(parser, ':')) return 0;
    if (strcmp(key, "observations") == 0) {
      if ((fields & 1u) != 0 || !sm_parse_observations(parser, request)) {
        return sm_parser_fail(parser, "invalid or duplicate observations");
      }
      fields |= 1u;
    } else if (strcmp(key, "prior") == 0) {
      if ((fields & 2u) != 0 || !sm_parse_parameters(parser, &request->fit.prior)) {
        return sm_parser_fail(parser, "invalid or duplicate prior");
      }
      fields |= 2u;
    } else if (strcmp(key, "incumbent") == 0) {
      if ((fields & 4u) != 0 || !sm_parse_parameters(parser, &request->fit.incumbent)) {
        return sm_parser_fail(parser, "invalid or duplicate incumbent");
      }
      fields |= 4u;
    } else if (strcmp(key, "fineGrid") == 0) {
      if ((fields & 8u) != 0 || !sm_parse_boolean(parser, &request->fit.fine_grid)) {
        return sm_parser_fail(parser, "invalid or duplicate fineGrid");
      }
      fields |= 8u;
    } else if (strcmp(key, "maxThreads") == 0) {
      int64_t threads = 0;
      if ((fields & 16u) != 0 ||
          !sm_parse_integer(parser, 1, SM_HABIT_MAX_THREADS, &threads)) {
        return sm_parser_fail(parser, "invalid or duplicate maxThreads");
      }
      request->fit.max_threads = (size_t)threads;
      fields |= 16u;
    } else if (strcmp(key, "testedThrough") == 0) {
      if ((fields & 32u) != 0 ||
          !sm_parse_nullable_timestamp(
              parser, &request->has_tested_through, &request->tested_through)) {
        return sm_parser_fail(parser, "invalid or duplicate testedThrough");
      }
      fields |= 32u;
    } else if (strcmp(key, "proposal") == 0) {
      if ((fields & 64u) != 0 || !sm_parse_proposal(parser, request)) {
        return sm_parser_fail(parser, "invalid or duplicate proposal");
      }
      fields |= 64u;
    } else {
      return sm_parser_fail(parser, "unknown fit field");
    }
    sm_skip_space(parser);
    if (sm_consume(parser, '}')) break;
    if (!sm_expect(parser, ',')) return 0;
  }
  if ((fields & 31u) != 31u) return sm_parser_fail(parser, "missing fit field");
  request->fit.observations = request->observations;
  *parsed_fields = fields;
  return 1;
}

SmStatus sm_protocol_parse_request(
    const char *text,
    size_t length,
    SmProtocolRequest *request,
    SmError *error) {
  if (error != NULL) {
    error->code = SM_OK;
    error->message[0] = '\0';
  }
  if (text == NULL || request == NULL || length == 0 || length > SM_PROTOCOL_MAX_FRAME) {
    if (error != NULL) {
      error->code = SM_INVALID_ARGUMENT;
      snprintf(error->message, sizeof(error->message), "invalid protocol frame size");
    }
    return SM_INVALID_ARGUMENT;
  }
  memset(request, 0, sizeof(*request));
  SmParser parser = {text, length, 0, error};
  unsigned fields = 0;
  unsigned fit_fields = 0;
  int has_fit = 0;
  int64_t protocol_version = 0;
  int64_t request_id = 0;
  char operation[16] = {0};
  if (!sm_expect(&parser, '{')) return SM_INVALID_ARGUMENT;
  sm_skip_space(&parser);
  if (sm_consume(&parser, '}')) {
    sm_parser_fail(&parser, "empty protocol request");
    return SM_INVALID_ARGUMENT;
  }
  while (parser.position < parser.length) {
    char key[32];
    if (!sm_parse_string(&parser, key, sizeof(key)) || !sm_expect(&parser, ':')) {
      return SM_INVALID_ARGUMENT;
    }
    if (strcmp(key, "protocolVersion") == 0) {
      if ((fields & 1u) != 0 ||
          !sm_parse_integer(&parser, 1, SM_HABIT_PROTOCOL_VERSION, &protocol_version)) {
        sm_parser_fail(&parser, "unsupported or duplicate protocolVersion");
        return SM_INVALID_ARGUMENT;
      }
      fields |= 1u;
    } else if (strcmp(key, "requestId") == 0) {
      if ((fields & 2u) != 0 || !sm_parse_integer(&parser, 1, SM_MAX_SAFE_INTEGER, &request_id)) {
        sm_parser_fail(&parser, "invalid or duplicate requestId");
        return SM_INVALID_ARGUMENT;
      }
      fields |= 2u;
    } else if (strcmp(key, "operation") == 0) {
      if ((fields & 4u) != 0 || !sm_parse_string(&parser, operation, sizeof(operation))) {
        sm_parser_fail(&parser, "invalid or duplicate operation");
        return SM_INVALID_ARGUMENT;
      }
      fields |= 4u;
    } else if (strcmp(key, "request") == 0) {
      if ((fields & 8u) != 0 || has_fit || !sm_parse_fit(&parser, request, &fit_fields)) {
        sm_parser_fail(&parser, "invalid or duplicate fit request");
        return SM_INVALID_ARGUMENT;
      }
      has_fit = 1;
      fields |= 8u;
    } else {
      sm_parser_fail(&parser, "unknown protocol field");
      return SM_INVALID_ARGUMENT;
    }
    sm_skip_space(&parser);
    if (sm_consume(&parser, '}')) break;
    if (!sm_expect(&parser, ',')) return SM_INVALID_ARGUMENT;
  }
  sm_skip_space(&parser);
  if (parser.position != parser.length) {
    sm_parser_fail(&parser, "trailing protocol content");
    return SM_INVALID_ARGUMENT;
  }
  if (fields != 7u && fields != 15u) {
    sm_parser_fail(&parser, "missing protocol field");
    return SM_INVALID_ARGUMENT;
  }
  if (strcmp(operation, "describe") == 0) {
    if (has_fit) {
      sm_parser_fail(&parser, "describe cannot include fit request");
      return SM_INVALID_ARGUMENT;
    }
    request->operation = SM_OPERATION_DESCRIBE;
  } else if (strcmp(operation, "fit") == 0) {
    if (!has_fit || fit_fields != 31u) {
      sm_parser_fail(&parser, "fit request is required without personal-fit fields");
      return SM_INVALID_ARGUMENT;
    }
    request->operation = SM_OPERATION_FIT;
  } else if (strcmp(operation, "personal-fit") == 0) {
    if (!has_fit || (fit_fields != 63u && fit_fields != 127u)) {
      sm_parser_fail(&parser, "complete personal-fit request is required");
      return SM_INVALID_ARGUMENT;
    }
    request->operation = SM_OPERATION_PERSONAL_FIT;
  } else {
    sm_parser_fail(&parser, "unknown operation");
    return SM_INVALID_ARGUMENT;
  }
  request->request_id = (uint64_t)request_id;
  return SM_OK;
}

static int sm_write_string(FILE *output, const char *text) {
  if (fputc('"', output) == EOF) return 0;
  for (const unsigned char *cursor = (const unsigned char *)text; *cursor != 0; cursor++) {
    const unsigned char value = *cursor;
    if (value == '"' || value == '\\') {
      if (fprintf(output, "\\%c", value) < 0) return 0;
    } else if (value == '\b' || value == '\f' || value == '\n' || value == '\r' || value == '\t') {
      const char escape = value == '\b' ? 'b' : value == '\f' ? 'f' : value == '\n' ? 'n'
                          : value == '\r' ? 'r' : 't';
      if (fprintf(output, "\\%c", escape) < 0) return 0;
    } else if (value < 0x20 || value >= 0x80) {
      if (fprintf(output, "\\u%04x", value) < 0) return 0;
    } else if (fputc(value, output) == EOF) {
      return 0;
    }
  }
  return fputc('"', output) != EOF;
}

static int sm_write_prefix(FILE *output, uint64_t request_id) {
  if (fprintf(output, "{\"ok\":true,\"requestId\":%" PRIu64, request_id) < 0) return 0;
  if (fprintf(output, ",\"protocolVersion\":%d,\"engineVersion\":", SM_HABIT_PROTOCOL_VERSION) < 0) {
    return 0;
  }
  if (!sm_write_string(output, sm_habit_fit_engine_version())) return 0;
  return 1;
}

int sm_protocol_write_describe(FILE *output, uint64_t request_id) {
  if (!sm_write_prefix(output, request_id)) return 0;
  if (fprintf(output, ",\"result\":{\"operations\":[\"describe\",\"fit\",\"personal-fit\"],\"maxObservations\":%u,\"maxThreads\":%u,\"threadRuntime\":",
              SM_HABIT_MAX_OBSERVATIONS, SM_HABIT_MAX_THREADS) < 0) {
    return 0;
  }
  if (!sm_write_string(output, sm_runtime_name())) return 0;
  return fprintf(output, "}}\n") >= 0;
}

static int sm_valid_result(const SmHabitFitResult *result, double elapsed_ms) {
  if (result == NULL || !isfinite(elapsed_ms) || elapsed_ms < 0.0 ||
      (result->fitted != 0 && result->fitted != 1) ||
      result->fitted_key_count > 3 ||
      (result->fitted == 0 && (result->fitted_key_count != 0 || result->iterations != 0)) ||
      (result->fitted == 1 && (result->fitted_key_count == 0 || result->iterations == 0)) ||
      result->evidence_count > SM_HABIT_MAX_OBSERVATIONS ||
      result->distinct_days > result->evidence_count) {
    return 0;
  }
  const SmHabitParameters *parameters = &result->parameters;
  const double values[] = {
      parameters->alpha, parameters->beta, parameters->rho, parameters->h_min,
      parameters->h_max, parameters->q, parameters->discrimination};
  for (size_t index = 0; index < sizeof(values) / sizeof(values[0]); index++) {
    if (!isfinite(values[index])) return 0;
  }
  for (size_t index = 0; index < 4; index++) {
    if (!isfinite(parameters->thresholds[index])) return 0;
  }
  for (size_t index = 0; index < result->fitted_key_count; index++) {
    const int key = result->fitted_keys[index];
    if (key < 0 || key > 2 || !isfinite(result->posterior_sd[key]) || result->posterior_sd[key] < 0.0) {
      return 0;
    }
  }
  return 1;
}

static int sm_write_parameters(FILE *output, const SmHabitParameters *parameters) {
  return fprintf(
             output,
             "{\"alpha\":%.17g,\"beta\":%.17g,\"rho\":%.17g,\"hMin\":%.17g,\"hMax\":%.17g,\"q\":%.17g,\"discrimination\":%.17g,\"thresholds\":[%.17g,%.17g,%.17g,%.17g]}",
             parameters->alpha, parameters->beta, parameters->rho, parameters->h_min,
             parameters->h_max, parameters->q, parameters->discrimination,
             parameters->thresholds[0], parameters->thresholds[1], parameters->thresholds[2],
             parameters->thresholds[3]) >= 0;
}

static const char *const sm_rate_keys[] = {"alpha", "beta", "rho"};

static int sm_write_fit_result(FILE *output, const SmHabitFitResult *result) {
  if (fprintf(output, "{\"fitted\":%s,\"reason\":", result->fitted ? "true" : "false") < 0) {
    return 0;
  }
  if (!sm_write_string(
          output, result->fitted ? "grid_posterior_estimated" : "insufficient_or_unidentifiable_evidence")) {
    return 0;
  }
  if (fprintf(output, ",\"parameters\":") < 0 || !sm_write_parameters(output, &result->parameters)) {
    return 0;
  }
  if (fprintf(output, ",\"fittedKeys\":[") < 0) return 0;
  for (size_t index = 0; index < result->fitted_key_count; index++) {
    if (fprintf(output, "%s", index == 0 ? "" : ",") < 0 ||
        !sm_write_string(output, sm_rate_keys[result->fitted_keys[index]])) {
      return 0;
    }
  }
  if (fprintf(output, "],\"posteriorSd\":{") < 0) return 0;
  for (size_t index = 0; index < result->fitted_key_count; index++) {
    const int key = result->fitted_keys[index];
    if (fprintf(output, "%s", index == 0 ? "" : ",") < 0 ||
        !sm_write_string(output, sm_rate_keys[key]) ||
        fprintf(output, ":%.17g", result->posterior_sd[key]) < 0) {
      return 0;
    }
  }
  return fprintf(
             output, "},\"evidenceCount\":%zu,\"distinctDays\":%zu,\"iterations\":%" PRIu64 "}",
             result->evidence_count, result->distinct_days, result->iterations) >= 0;
}

int sm_protocol_write_fit(
    FILE *output,
    uint64_t request_id,
    const SmHabitFitResult *result,
    double elapsed_ms) {
  if (!sm_valid_result(result, elapsed_ms) || !sm_write_prefix(output, request_id)) return 0;
  if (fprintf(output, ",\"result\":") < 0 || !sm_write_fit_result(output, result) ||
      fprintf(output, ",\"elapsedMs\":%.17g}\n", elapsed_ms) < 0) {
    return 0;
  }
  return 1;
}

static int sm_valid_parameter_set(const SmHabitParameters *parameters) {
  const double values[] = {
      parameters->alpha, parameters->beta, parameters->rho, parameters->h_min,
      parameters->h_max, parameters->q, parameters->discrimination};
  for (size_t index = 0; index < sizeof(values) / sizeof(values[0]); index++) {
    if (!isfinite(values[index])) return 0;
  }
  for (size_t index = 0; index < 4; index++) {
    if (!isfinite(parameters->thresholds[index])) return 0;
  }
  return 1;
}

static int sm_valid_metrics(const SmValidationMetrics *metrics) {
  if (!isfinite(metrics->ordinal_log_loss) || !isfinite(metrics->mae) ||
      !isfinite(metrics->rmse) ||
      (metrics->has_weighted_kappa != 0 && metrics->has_weighted_kappa != 1) ||
      (metrics->has_interval_coverage != 0 && metrics->has_interval_coverage != 1) ||
      (metrics->has_interval_width != 0 && metrics->has_interval_width != 1) ||
      (metrics->has_weighted_kappa && !isfinite(metrics->weighted_kappa)) ||
      (metrics->has_interval_coverage && !isfinite(metrics->interval_coverage)) ||
      (metrics->has_interval_width && !isfinite(metrics->interval_width))) {
    return 0;
  }
  return 1;
}

static int sm_valid_prediction_rows(const SmForecastRow *rows, size_t count) {
  if (count > SM_HABIT_MAX_OBSERVATIONS) return 0;
  for (size_t index = 0; index < count; index++) {
    if (rows[index].at_ms < 0 || rows[index].at_ms > SM_MAX_DATE_MS ||
        rows[index].actual < 0 || rows[index].actual >= (int)SM_ORDINAL_LEVELS) {
      return 0;
    }
    double total = 0.0;
    for (size_t level = 0; level < SM_ORDINAL_LEVELS; level++) {
      const double probability = rows[index].probabilities[level];
      if (!isfinite(probability) || probability < 0.0 || probability > 1.0) return 0;
      total += probability;
    }
    if (!isfinite(total) || fabs(total - 1.0) > 1e-6) return 0;
  }
  return 1;
}

static int sm_valid_window(const SmPersonalWindow *window) {
  const int present[] = {
      window->has_train_from, window->has_train_through,
      window->has_test_from, window->has_test_through};
  const int64_t values[] = {
      window->train_from, window->train_through, window->test_from, window->test_through};
  for (size_t index = 0; index < 4; index++) {
    if ((present[index] != 0 && present[index] != 1) ||
        (present[index] && (values[index] < 0 || values[index] > SM_MAX_DATE_MS))) {
      return 0;
    }
  }
  return 1;
}

static int sm_valid_personal_batch(const SmPersonalFitBatch *batch, double elapsed_ms) {
  if (batch == NULL || !sm_valid_result(&batch->fit, elapsed_ms) ||
      (batch->can_propose != 0 && batch->can_propose != 1) ||
      batch->training_summary.observation_days != batch->fit.distinct_days ||
      batch->training_summary.rate_count != batch->fit.fitted_key_count ||
      !sm_valid_parameter_set(&batch->evaluation.parameters) ||
      !sm_valid_window(&batch->evaluation.window) ||
      (batch->evaluation.source_ai != 0 && batch->evaluation.source_ai != 1) ||
      batch->evaluation.candidate_key_count > 3 ||
      batch->evaluation.holdout_count > SM_HABIT_MAX_OBSERVATIONS ||
      batch->evaluation.prediction_count > batch->evaluation.holdout_count) {
    return 0;
  }
  size_t rating_total = 0;
  for (size_t level = 0; level < SM_ORDINAL_LEVELS; level++) {
    rating_total += batch->training_summary.rating_counts[level];
    if (batch->training_summary.rating_counts[level] > SM_HABIT_MAX_OBSERVATIONS) return 0;
  }
  if (rating_total != batch->fit.evidence_count) return 0;
  for (size_t index = 0; index < batch->training_summary.rate_count; index++) {
    const SmTrainingRateSummary *rate = &batch->training_summary.rates[index];
    if (rate->key != batch->fit.fitted_keys[index] || !isfinite(rate->current) ||
        !isfinite(rate->math) ||
        (rate->has_mean_next_change != 0 && rate->has_mean_next_change != 1) ||
        (rate->has_mean_next_change && !isfinite(rate->mean_next_change))) {
      return 0;
    }
  }
  int seen_keys[3] = {0};
  for (size_t index = 0; index < batch->evaluation.candidate_key_count; index++) {
    const int key = batch->evaluation.candidate_keys[index];
    if (key < 0 || key > 2 || seen_keys[key]) return 0;
    seen_keys[key] = 1;
  }
  const SmPersonalEvaluation *evaluation = &batch->evaluation;
  if ((evaluation->candidate_present != 0 && evaluation->candidate_present != 1) ||
      (evaluation->candidate_present &&
       (!sm_valid_metrics(&evaluation->candidate) ||
        evaluation->prediction_count != evaluation->holdout_count ||
        evaluation->holdout_count == 0)) ||
      (!evaluation->candidate_present && evaluation->prediction_count != 0) ||
      !sm_valid_prediction_rows(evaluation->predictions, evaluation->prediction_count) ||
      (evaluation->baseline_predictions_present != 0 &&
       evaluation->baseline_predictions_present != 1) ||
      (!evaluation->candidate_present && evaluation->baseline_predictions_present)) {
    return 0;
  }
  for (size_t baseline = 0; baseline < SM_BASELINE_COUNT; baseline++) {
    if ((evaluation->baseline_present[baseline] != 0 && evaluation->baseline_present[baseline] != 1) ||
        (evaluation->baseline_prediction_present[baseline] != 0 &&
         evaluation->baseline_prediction_present[baseline] != 1) ||
        evaluation->baseline_present[baseline] != evaluation->baseline_prediction_present[baseline] ||
        (evaluation->baseline_present[baseline] &&
         (!evaluation->baseline_predictions_present ||
          !sm_valid_metrics(&evaluation->baselines[baseline]) ||
          evaluation->baseline_prediction_counts[baseline] != evaluation->holdout_count)) ||
        (!evaluation->baseline_present[baseline] &&
         evaluation->baseline_prediction_counts[baseline] != 0) ||
        !sm_valid_prediction_rows(
            evaluation->baseline_predictions[baseline],
            evaluation->baseline_prediction_counts[baseline])) {
      return 0;
    }
  }
  if (evaluation->baseline_predictions_present) {
    for (size_t baseline = 0; baseline <= SM_BASELINE_INCUMBENT; baseline++) {
      if (!evaluation->baseline_prediction_present[baseline]) return 0;
    }
    if (evaluation->baseline_prediction_present[SM_BASELINE_MATH] != evaluation->source_ai) return 0;
  }
  return 1;
}

static int sm_write_metrics(FILE *output, const SmValidationMetrics *metrics) {
  if (fprintf(output, "{\"ordinalLogLoss\":%.17g,\"mae\":%.17g,\"rmse\":%.17g,\"weightedKappa\":",
              metrics->ordinal_log_loss, metrics->mae, metrics->rmse) < 0) {
    return 0;
  }
  if (metrics->has_weighted_kappa) {
    if (fprintf(output, "%.17g", metrics->weighted_kappa) < 0) return 0;
  } else if (fprintf(output, "null") < 0) return 0;
  if (fprintf(output, ",\"intervalCoverage\":") < 0) return 0;
  if (metrics->has_interval_coverage) {
    if (fprintf(output, "%.17g", metrics->interval_coverage) < 0) return 0;
  } else if (fprintf(output, "null") < 0) return 0;
  if (fprintf(output, ",\"intervalWidth\":") < 0) return 0;
  if (metrics->has_interval_width) {
    if (fprintf(output, "%.17g", metrics->interval_width) < 0) return 0;
  } else if (fprintf(output, "null") < 0) return 0;
  return fprintf(output, "}") >= 0;
}

static int sm_write_nullable_metrics(FILE *output, int present, const SmValidationMetrics *metrics) {
  if (!present) return fprintf(output, "null") >= 0;
  return sm_write_metrics(output, metrics);
}

static int sm_write_prediction_rows(FILE *output, const SmForecastRow *rows, size_t count) {
  if (fprintf(output, "[") < 0) return 0;
  for (size_t index = 0; index < count; index++) {
    if (fprintf(
            output,
            "%s{\"atMs\":%" PRId64 ",\"actual\":%d,\"probabilities\":[%.17g,%.17g,%.17g,%.17g,%.17g]}",
            index == 0 ? "" : ",", rows[index].at_ms, rows[index].actual,
            rows[index].probabilities[0], rows[index].probabilities[1],
            rows[index].probabilities[2], rows[index].probabilities[3],
            rows[index].probabilities[4]) < 0) {
      return 0;
    }
  }
  return fprintf(output, "]") >= 0;
}

static int sm_write_nullable_time(FILE *output, int present, int64_t value) {
  return present ? fprintf(output, "%" PRId64, value) >= 0 : fprintf(output, "null") >= 0;
}

static int sm_write_training_summary(FILE *output, const SmTrainingSummary *summary) {
  if (fprintf(
          output,
          "{\"observationDays\":%zu,\"ratingCounts\":[%zu,%zu,%zu,%zu,%zu],\"rates\":[",
          summary->observation_days, summary->rating_counts[0], summary->rating_counts[1],
          summary->rating_counts[2], summary->rating_counts[3], summary->rating_counts[4]) < 0) {
    return 0;
  }
  static const char *const transitions[] = {"none", "reinforcement", "decline", "recovery"};
  for (size_t index = 0; index < summary->rate_count; index++) {
    const SmTrainingRateSummary *rate = &summary->rates[index];
    if (fprintf(
            output,
            "%s{\"key\":\"%s\",\"transition\":\"%s\",\"current\":%.17g,\"math\":%.17g,\"comparableNextRatings\":%zu,\"meanNextChange\":",
            index == 0 ? "" : ",", sm_rate_keys[rate->key], transitions[rate->transition],
            rate->current, rate->math, rate->comparable_next_ratings) < 0) {
      return 0;
    }
    if (rate->has_mean_next_change) {
      if (fprintf(output, "%.17g", rate->mean_next_change) < 0) return 0;
    } else if (fprintf(output, "null") < 0) return 0;
    if (fprintf(output, "}") < 0) return 0;
  }
  return fprintf(output, "]}") >= 0;
}

int sm_protocol_write_personal_fit(
    FILE *output,
    uint64_t request_id,
    const SmPersonalFitBatch *batch,
    double elapsed_ms) {
  if (!sm_valid_personal_batch(batch, elapsed_ms) || !sm_write_prefix(output, request_id)) return 0;
  const SmPersonalEvaluation *evaluation = &batch->evaluation;
  if (fprintf(output, ",\"result\":{\"fit\":") < 0 ||
      !sm_write_fit_result(output, &batch->fit) ||
      fprintf(output, ",\"canPropose\":%s,\"trainingSummary\":",
              batch->can_propose ? "true" : "false") < 0 ||
      !sm_write_training_summary(output, &batch->training_summary) ||
      fprintf(output, ",\"evaluation\":{\"source\":\"%s\",\"candidateKeys\":[",
              evaluation->source_ai ? "ai" : "math") < 0) {
    return 0;
  }
  for (size_t index = 0; index < evaluation->candidate_key_count; index++) {
    if (fprintf(output, "%s", index == 0 ? "" : ",") < 0 ||
        !sm_write_string(output, sm_rate_keys[evaluation->candidate_keys[index]])) {
      return 0;
    }
  }
  if (fprintf(output, "],\"parameters\":") < 0 ||
      !sm_write_parameters(output, &evaluation->parameters) ||
      fprintf(output, ",\"candidate\":") < 0 ||
      !sm_write_nullable_metrics(output, evaluation->candidate_present, &evaluation->candidate) ||
      fprintf(output, ",\"baselines\":{") < 0) {
    return 0;
  }
  static const char *const baseline_names[] = {"last", "median", "mean", "ewma", "incumbent", "math"};
  for (size_t baseline = 0; baseline < SM_BASELINE_COUNT; baseline++) {
    if (fprintf(output, "%s\"%s\":", baseline == 0 ? "" : ",", baseline_names[baseline]) < 0 ||
        !sm_write_nullable_metrics(
            output, evaluation->baseline_present[baseline], &evaluation->baselines[baseline])) {
      return 0;
    }
  }
  if (fprintf(output, "},\"validation\":{\"decision\":") < 0 ||
      !sm_write_string(output, evaluation->validation.decision) ||
      fprintf(output, ",\"reason\":") < 0 ||
      !sm_write_string(output, evaluation->validation.reason) ||
      fprintf(output, "},\"holdoutCount\":%zu,\"window\":{\"trainFrom\":",
              evaluation->holdout_count) < 0 ||
      !sm_write_nullable_time(
          output, evaluation->window.has_train_from, evaluation->window.train_from) ||
      fprintf(output, ",\"trainThrough\":") < 0 ||
      !sm_write_nullable_time(
          output, evaluation->window.has_train_through, evaluation->window.train_through) ||
      fprintf(output, ",\"testFrom\":") < 0 ||
      !sm_write_nullable_time(
          output, evaluation->window.has_test_from, evaluation->window.test_from) ||
      fprintf(output, ",\"testThrough\":") < 0 ||
      !sm_write_nullable_time(
          output, evaluation->window.has_test_through, evaluation->window.test_through) ||
      fprintf(output, "},\"predictions\":") < 0 ||
      !sm_write_prediction_rows(
          output, evaluation->predictions, evaluation->prediction_count)) {
    return 0;
  }
  if (evaluation->baseline_predictions_present) {
    if (fprintf(output, ",\"baselinePredictions\":{") < 0) return 0;
    int first = 1;
    for (size_t baseline = 0; baseline < SM_BASELINE_COUNT; baseline++) {
      if (!evaluation->baseline_prediction_present[baseline]) continue;
      if (fprintf(output, "%s\"%s\":", first ? "" : ",", baseline_names[baseline]) < 0 ||
          !sm_write_prediction_rows(
              output, evaluation->baseline_predictions[baseline],
              evaluation->baseline_prediction_counts[baseline])) {
        return 0;
      }
      first = 0;
    }
    if (fprintf(output, "}") < 0) return 0;
  }
  return fprintf(output, "}},\"elapsedMs\":%.17g}\n", elapsed_ms) >= 0;
}

int sm_protocol_write_error(
    FILE *output,
    uint64_t request_id,
    SmStatus status,
    const char *message) {
  const char *code = status == SM_OUT_OF_MEMORY ? "OUT_OF_MEMORY"
                     : status == SM_RUNTIME_FAILURE ? "NATIVE_RUNTIME_FAILURE"
                                                    : "INVALID_REQUEST";
  if (fprintf(output, "{\"ok\":false,\"requestId\":%" PRIu64 ",\"protocolVersion\":%d,\"engineVersion\":",
              request_id, SM_HABIT_PROTOCOL_VERSION) < 0 ||
      !sm_write_string(output, sm_habit_fit_engine_version()) ||
      fprintf(output, ",\"error\":{\"code\":") < 0 || !sm_write_string(output, code) ||
      fprintf(output, ",\"message\":") < 0 ||
      !sm_write_string(output, message == NULL ? "native request failed" : message) ||
      fprintf(output, "}}\n") < 0) {
    return 0;
  }
  return 1;
}
