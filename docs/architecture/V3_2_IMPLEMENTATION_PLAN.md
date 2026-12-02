# StepMark V3.2 Engineering and Modular Architecture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Repair the P0 evidence path, establish enforceable module boundaries, migrate the designated habit workload to C17, connect all five delivered Rust research models through AI/Worker/registry/PostgreSQL/UI, and produce evidence-backed V3.2 acceptance reports.

**Architecture:** Keep the existing modular monolith and public APIs. Add application-owned ports, fixed-path native subprocess adapters, owner-scoped persistence and research projections; keep independent TypeScript and Python numerical references. Move code in vertical, testable slices rather than restructuring the whole repository.

**Tech Stack:** TypeScript 5.9, Next.js 16.4, React 19.2, Prisma 7.10, PostgreSQL 17.11, Node.js 24, C17/GCC 14.2, Rust 1.100/stable, Python 3.12 + NumPy/SciPy.

**Spec:** `docs/architecture/V3_2_MODULAR_DESIGN.md`

## Global Constraints

- Work only in `E:\StepMark`; never reclone, clean, reset, restore, stash, force overwrite or discard existing work.
- Do not run `git commit`, `git push`, create a PR or publish anything. HEAD must remain `6f4b61dd29f6baf284b7fbdfd399b060ada6fc84` unless the user independently changes it.
- Preserve Qwen's validated mathematical formulas, constants, operation order and RNG semantics. Native boundary changes must not alter numerical results.
- Every behavior change uses RED -> minimal implementation -> GREEN. Record actual commands and counts; do not claim unrun browser, device, real-user or real-provider validation.
- All research results remain `adoptionAllowed:false`. B03/B05/B07/B09 remain pending and return `UNSUPPORTED` when invoked.
- No silent TS fallback for a request assigned to C/Rust. No AI-generated code execution, direct AI DB writes or direct client-native access.
- Use only isolated PostgreSQL temporary instances and synthetic data. Explicitly set both `DATABASE_URL` and `DIRECT_URL`; stop every started test instance.
- Do not start/restart the user's development server. Build artifacts that modify tracked files must be restored by a literal edit after inspecting the diff.
- Keep approved UI strings exactly as written in the spec. Values displayed in UI must come from API data.
- Each task ends with focused tests, relevant regression tests, diff review and a report entry. There is no commit step.

---

### Task 1: A00 Module Map and Enforced Boundaries

**Files:**
- Create: `apps/web/test/module-boundaries.test.mjs`
- Create: `docs/architecture/README.md`
- Create: `docs/architecture/ADR/0001-modular-monolith-native-boundaries.md`
- Modify: `apps/web/package.json`

**Interfaces:**
- Produces: `npm run test:boundaries --workspace @stepmark/web`.
- Produces: a current-file-to-module map used by every later task.
- Boundary rule: `packages/core/src/ai-native-research` and native model sources cannot import Web, Prisma, AI SDK, HTTP or DB modules; API routes cannot import concrete native adapters.

- [ ] **Step 1: Write a failing structural test**

Use Node's test runner and TypeScript's AST only for TypeScript files; use direct source checks for Rust/C. The initial fixture assertion must name the new concrete adapter path, which does not yet exist, and fail with `NATIVE_PORT_MISSING`.

```js
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
test("public research contracts stay pure and native port exists", () => {
  const port = resolve(root, "apps/web/src/server/native/native-compute-port.ts");
  assert.equal(existsSync(port), true, "NATIVE_PORT_MISSING");
  for (const name of ["types.ts", "validate.ts", "index.ts"]) {
    const source = readFileSync(resolve(root, `packages/core/src/ai-native-research/${name}`), "utf8");
    assert.doesNotMatch(source, /@prisma|next\/|apps\/web|ai-gateway|model-fit-queue/);
  }
  for (const name of ["main.rs", "protocol.rs", "registry.rs", "result.rs"]) {
    const source = readFileSync(resolve(root, `packages/core/native-research/src/${name}`), "utf8");
    assert.doesNotMatch(source, /std::net|reqwest|postgres|sqlx/);
  }
});
```

- [ ] **Step 2: Verify RED**

Run: `node --test apps/web/test/module-boundaries.test.mjs`  
Expected: FAIL with `NATIVE_PORT_MISSING`.

- [ ] **Step 3: Add the minimal public port and script**

Create `native-compute-port.ts` with no infrastructure imports:

```ts
export type NativeExecutionControl = Readonly<{
  timeoutMs: number;
  maxThreads: number;
  memoryBudgetMb: number;
  signal?: AbortSignal;
}>;

export type NativeExecutionTrace = Readonly<{
  requestText: string;
  requestHash: string;
  responseText: string;
  responseHash: string;
  engineVersion: string;
  engineSha256: string;
  protocolVersion: number;
  schemaVersion: number | null;
  startedAt: string;
  finishedAt: string;
}>;

export interface NativeComputePort<Request, Result> {
  describe(): Promise<unknown>;
  run(
    request: Request,
    control: NativeExecutionControl
  ): Promise<Readonly<{ result: Result; trace: NativeExecutionTrace }>>;
}
```

Add `"test:boundaries": "node --test test/module-boundaries.test.mjs"` to the Web scripts. The port is a contract only; no adapter or fallback is introduced here.

- [ ] **Step 4: Document the real map and verify GREEN**

In `README.md`, map every existing file named in the spec to its logical module, public entry, owner, dependencies and tests. Mark current C17 production integration, native IPC, research UI, B10 UI and real DB acceptance as absent/unverified rather than creating empty substitutes. Record legacy coupling separately from the new enforced boundary.

Run: `npm run test:boundaries --workspace @stepmark/web && npm run typecheck`  
Expected: boundary test PASS; all three typechecks PASS.

- [ ] **Step 5: Review the task**

Run: `git diff --check && git status --short`  
Record the new public port and boundary rule in `AI_NATIVE_KIMI_REPORT.md` when the report is created in Task 12. Do not commit.

---

### Task 2: A01 Repair Migrations and Preserve Historical IDs

**Files:**
- Modify: `apps/web/prisma/migrations/20261128120000_quant_evidence_fields/migration.sql`
- Modify: `apps/web/prisma/migrations/20261129120000_opportunity_state_corrections/migration.sql`
- Modify: `apps/web/prisma/schema.prisma`
- Create: `apps/web/scripts/with-isolated-postgres.mjs`
- Create: `apps/web/prisma/migrations/20261201080000_schema_index_reconciliation/migration.sql`
- Create: `apps/web/test/migration-upgrade.test.ts`
- Modify: `apps/web/package.json`

**Interfaces:**
- Produces: `npm run test:migrations --workspace @stepmark/web`.
- Produces: `with-isolated-postgres.mjs <command...>` that creates a loopback-only temporary instance, prints redacted connection metadata, runs the command with both URLs, and stops the server in `finally`.
- Preserves: all migration directory names and historical `PredictionRecord.id` values.

- [ ] **Step 1: Add failing migration and schema-consistency tests**

The test deploys to an empty isolated database, then builds a second database at the pre-`20261128120000` state with one row for each `DONE/MISSED/NO_CUE/UNKNOWN` branch and correction equivalents. Assert row IDs, counts and states before/after. Also assert that Prisma's `PredictionRecord.id` maps to PostgreSQL `text`, and create/update/settle a UUID-shaped text ID.

```ts
test("all migrations deploy and legacy opportunity states survive", async () => {
  const empty = await deployEmptyDatabase();
  assert.equal(empty.failed, 0);
  const upgraded = await upgradeLegacyFixture();
  assert.deepEqual(upgraded.states, ["DONE", "MISSED", "NO_CUE", "UNKNOWN"]);
  assert.equal(upgraded.eventCountBefore, upgraded.eventCountAfter);
  assert.equal(upgraded.correctionCountBefore, upgraded.correctionCountAfter);
  assert.equal(upgraded.predictionIdColumnType, "text");
  assert.equal(upgraded.predictionRoundTrip.id, upgraded.predictionRoundTrip.inputId);
});
```

- [ ] **Step 2: Verify RED against the original files**

Run: `npm run test:migrations --workspace @stepmark/web`  
Expected: empty deploy fails at `20261128120000_quant_evidence_fields` with SQLSTATE 42804. Record this as the RED migration gate; do not weaken the assertion.

- [ ] **Step 3: Apply minimal SQL and Prisma fixes**

Cast each complete `CASE` expression, not just one branch:

```sql
SET "outcomeState" = (CASE
  WHEN "eligible" AND "completed" THEN 'DONE'
  WHEN "eligible" AND NOT "completed" THEN 'MISSED'
  WHEN NOT "eligible" AND NOT "completed" THEN 'NO_CUE'
  ELSE 'UNKNOWN'
END)::"OpportunityState";
```

Apply the same complete-expression cast to both columns in `20261129120000_opportunity_state_corrections`. Change only the native type annotation for the prediction ID:

```prisma
model PredictionRecord {
  id String @id @default(uuid()) @db.Text
  // Keep every other existing field and relation unchanged in this task.
}
```

The runner must use `initdb --auth=trust --no-locale --encoding=UTF8`, `listen_addresses=127.0.0.1`, an ephemeral free port and `pg_ctl ... -m fast -w stop` in `finally`. Never default to port 5432 or an existing database.

- [ ] **Step 4: Verify GREEN and inspect actual structure**

Run: `npm run db:generate && npm run test:migrations --workspace @stepmark/web`  
Expected: all 25 original migrations plus the schema-index reconciliation deploy; all state rows and record counts match; prediction create/update/settle passes.

Run a schema diff against the migrated empty database and inspect `PredictionRecord_pkey` and its indexes. Preserve any unexpected diff as a failing finding rather than editing the expected output to match.

- [ ] **Step 5: Review and leave no server running**

Run: `git diff --check && git diff -- apps/web/prisma`  
Assert the temporary PostgreSQL process is stopped and the connection targets printed by Prisma are the isolated host/port/database. Do not commit.

---

### Task 3: A02 Queue Drain, Backpressure and Real Job Receipts

**Files:**
- Modify: `apps/web/src/server/model-fit-queue.ts`
- Modify: `apps/web/src/app/api/v1/quant/habits/[id]/fit/route.ts`
- Modify: `apps/web/test/model-fit-queue.test.ts`
- Create: `apps/web/test/model-fit-queue-postgres.test.ts`
- Modify: `apps/web/test/habit-model-fit-route.test.mjs`

**Interfaces:**
- `processModelFitJobs` consumes `batchSize`, `jobConcurrency`, `computeThreads`, `runFit`, `runResearch`, `shouldStop` and timeout options.
- `enqueueHabitFitCheck` returns the real `{ jobId, status, consentScope, merged }` for both new and merged jobs.
- Accepted due jobs drain regardless of `maxQueueDepth`; the water mark is checked only before accepting new work.

- [ ] **Step 1: Add failing unit and real-DB cases**

Replace the old test that expects zero claims at the threshold. Add these independent cases: equal threshold, above threshold, graceful stop, recovery, merge while pending, correction while claimed, completion then newer revision, other user and archived habit.

```ts
test("accepted due backlog drains at and above the admission watermark", async () => {
  const db = await postgresFixture({ pendingJobs: 4, maxQueueDepth: 2 });
  const first = await processModelFitJobs(db, { batchSize: 2, jobConcurrency: 1, maxQueueDepth: 2 });
  const second = await processModelFitJobs(db, { batchSize: 2, jobConcurrency: 1, maxQueueDepth: 2 });
  assert.equal(first.claimed + second.claimed, 4);
  assert.equal(await remainingDueJobs(db), 0);
});
```

- [ ] **Step 2: Verify RED**

Run focused unit tests and the isolated PostgreSQL test. Expected: the current `dueBacklog >= maxQueueDepth` return leaves four jobs unclaimed; receipt tests expose any synthetic/zero job ID.

- [ ] **Step 3: Implement admission control and transactional receipts**

Delete the consumer-side backlog return. Keep `shouldStop` before each new claim. Admission checks live in the enqueue use case and never delete or defer already accepted evidence work.

For merge, use a transaction and owner-scoped job lookup. Return the stored row after dedupe/merge, not a synthesized ID:

```ts
return {
  jobId: stored.id,
  status: stored.status,
  consentScope: stored.consentScope as "persistent" | "one_shot" | null,
  merged: existed
};
```

Use conditional updates with job ID, current status, attempts and lease token. Merge retains the greatest pending evidence revision and the exact consent bound to that request. No external AI call occurs inside this transaction.

- [ ] **Step 4: Verify real concurrency and GREEN**

Run two separate Node Worker processes against the same isolated DB. Assert one claimant for a shared job, per-user claim limits, independent progress for different users, expired lease recovery, old-token zero writes, cancellation and revocation.

Run: `npm run test:integration --workspace @stepmark/web` with the isolated URLs, then the focused queue tests. Expected: all cases PASS; old behavior is not preserved merely to keep the obsolete test green.

- [ ] **Step 5: Review the task**

Run `git diff --check` and inspect the complete queue/API diff. Record claimed/remaining counts at threshold, above threshold, stopped and recovered. Do not commit.

---

### Task 4: A03–A05 Forward Predictions, Settlement and Worker Semantics

**Files:**
- Modify: `packages/core/src/habit-state-space.ts`
- Modify: `packages/core/test/habit-forward-forecast.test.ts`
- Modify: `apps/web/src/server/habit-model-fit-service.ts`
- Modify: `apps/web/src/server/habit-model-fit-persistence.ts`
- Modify: `apps/web/src/server/prediction-record-service.ts`
- Modify: `apps/web/src/server/quant-snapshots.ts`
- Modify: `apps/web/src/server/model-fit-worker-config.ts`
- Modify: `apps/web/scripts/run-model-fit-jobs.ts`
- Modify: `apps/web/prisma/schema.prisma`
- Create: `apps/web/prisma/migrations/20261201090000_prediction_trace_and_idempotency/migration.sql`
- Modify: `apps/web/test/prediction-record.test.ts`
- Modify: `apps/web/test/habit-model-fit-persistence.test.ts`

**Interfaces:**
- `forecastHabitNextDay(observations, parameters, issuedAtMs)` targets the next UTC day after issuance.
- `ModelFitJob` gains optional `requestText`, `responseText`, `requestHash`, `responseHash`, `evidenceRevisionHash`, `inputRevisionText`, `modelVersion`, `parameterVersion`, `engineVersion`, `engineSha256`, `protocolVersion`, `schemaVersion` fields in this migration; native tasks populate them in later tasks.
- `PredictionRecord` gains nullable `issuanceKey`, `jobId`, `inputHash`, `configHash`, `modelVersion`, `engineVersion`, `inputRevisionText`; legacy integer `inputRevision` remains readable.
- Worker defaults: `batchSize=3`, `jobConcurrency=1`, `computeThreads=1`.

- [ ] **Step 1: Add failing time, owner, revision and idempotency cases**

Use one observation on UTC day 1 and issuance on day 10. Assert target day 11, not day 2. Assert `predictedAt < targetFrom <= targetThrough`. Add old-row reads, duplicate issuance, two concurrent settlements, late labels, missing terminal state, cross-owner reflections and correction/deletion invalidation.

```ts
test("forecast targets the day after actual issuance", () => {
  const forecast = forecastHabitNextDay(
    [{ atMs: DAY, level: 2, transition: "reinforcement" }],
    parameters,
    10 * DAY + 1000
  );
  assert.equal(forecast?.targetAtMs, 11 * DAY);
});
```

- [ ] **Step 2: Verify RED**

Run the core forward test and Web prediction tests. Expected: the existing implementation returns day 2 and the new persistence fields/terminal cases fail.

- [ ] **Step 3: Implement the minimal time and persistence corrections**

Compute the target from `issuedAtMs`:

```ts
const issuedDay = Math.floor(issuedAtMs / FORWARD_DAY_MS);
const targetAtMs = (issuedDay + 1) * FORWARD_DAY_MS;
if (!(issuedAtMs < targetAtMs)) throw new RangeError("invalid forecast target");
```

Pass an explicit server-issued timestamp through the fit use case. Generate `issuanceKey` as SHA-256 over owner, subject, target definition/window, model/parameter versions and input revision/hash. Use a unique nullable column for new rows; do not rewrite old records.

Unify linked/standalone self-rating selection in one owner-scoped reader. Corrections and deletions mark affected pending evaluations invalid/superseded without rewriting the original distribution. Add the Worker option fields and separate batch size from actual in-flight task concurrency; do not claim CPU isolation until native tasks land.

- [ ] **Step 4: Verify GREEN and migration compatibility**

Run focused core/Web tests, migration tests and the real-DB prediction cases. Expected: day 11 target, idempotent create, one settlement writer, correct owner filtering and traceable invalidation.

Run: `npm test && npm run typecheck`  
Expected: previous 256 core tests plus new cases PASS; typechecks PASS.

- [ ] **Step 5: Review the task**

Inspect schema/migration and the entire time flow from route/Worker to stored row. Record actual target timestamps and database counts. Do not commit.

---

### Task 5: A06 C17 Public API, Protocol and Grid Equivalence

**Files:**
- Create: `packages/core/native/include/stepmark_habit_fit.h`
- Create: `packages/core/native/protocol.h`
- Create: `packages/core/native/protocol.c`
- Create: `packages/core/native/habit_fit.h`
- Create: `packages/core/native/habit_fit.c`
- Create: `packages/core/native/runtime.h`
- Create: `packages/core/native/runtime.c`
- Create: `packages/core/native/main.c`
- Create: `packages/core/native/tests/test_habit_fit.c`
- Create: `packages/core/scripts/build-habit-fit-c.mjs`
- Modify: `packages/core/scripts/compare-habit-fit-c.mjs`
- Delete after reviewed equivalence: `packages/core/native/habit_state_fit.c` (legacy single-file benchmark; removed only after all callers used the split build).

**Interfaces:**
- C17 public entry:

```c
typedef enum { SM_OK = 0, SM_INVALID_ARGUMENT = 1, SM_OUT_OF_MEMORY = 2 } SmStatus;

typedef struct {
  int64_t at_ms;
  int level; /* -1 denotes a missing ordinal observation */
  SmHabitTransition transition;
} SmHabitObservation;

typedef struct {
  double alpha, beta, rho, h_min, h_max, q, discrimination;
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

SmHabitFitWorkspace *sm_workspace_create(size_t observation_capacity);
void sm_workspace_destroy(SmHabitFitWorkspace *workspace);

typedef struct {
  const SmHabitObservation *observations;
  size_t observation_count;
  SmHabitParameters prior;
  SmHabitParameters incumbent;
  int fine_grid;
  size_t max_threads;
} SmHabitFitRequest;

SmStatus sm_habit_fit(
  const SmHabitFitRequest *request,
  SmHabitFitResult *result,
  SmHabitFitWorkspace *workspace,
  SmError *error
);
```

- No global mutable fitting state. Workspace create/destroy owns all reusable allocations; result ownership is documented and tested.
- Node build script produces a versioned binary and SHA-256 without changing the TS numerical reference.

- [ ] **Step 1: Write failing C unit and cross-language equivalence tests**

Cover 12/50/100/500 observations, coarse/fine grids, invalid lengths, non-finite input, allocation failure hooks, thread counts 1/2 and deterministic ordered reduction. Assert parameters and posterior SD within `1e-9`, with the existing observed maximum difference retained in the report.

```c
int main(void) {
  SmHabitFitResult a = {0}, b = {0};
  assert(sm_habit_fit(&request, &a, workspace_a, &error) == SM_OK);
  assert(sm_habit_fit(&request, &b, workspace_b, &error) == SM_OK);
  assert(close_enough(a.parameters.alpha, b.parameters.alpha, 1e-12));
  assert(a.iterations == b.iterations);
  return 0;
}
```

- [ ] **Step 2: Verify RED**

Run the new build/test script. Expected: FAIL because public split entry/binary is absent. Do not treat the existing standalone benchmark as satisfying this test.

- [ ] **Step 3: Move the validated grid implementation without changing formulas**

Extract protocol parsing and CLI from the numerical functions. Keep constants, loops and floating-point operation order unchanged in the first equivalence pass. Public functions validate lengths before allocation/indexing; runtime owns thread budgets; protocol rejects oversized/unknown/non-finite input.

Use `-std=c17 -O2 -Wall -Wextra -Werror -fstack-protector-strong`; run ASan/UBSan where the toolchain supports it. If MSYS2 lacks UBSan, record `unavailable` and run the available sanitizer rather than claiming it passed.

- [ ] **Step 4: Verify GREEN and reproducibility**

Run C tests twice and the TS/C comparison with identical inputs and seeds. Expected: deterministic result, no warnings, equivalent parameters/SD, binary version and SHA-256 printed. Keep the performance numbers even if slower than the old benchmark.

- [ ] **Step 5: Review the task**

Inspect all memory ownership and public/internal symbols. Verify no DB, AI, network or Web imports exist in native sources. Do not commit.

---

### Task 6: A06–A07 C17 Rolling Validation, Bootstrap and Worker Adapter

**Files:**
- Create: `packages/core/native/validation.h`
- Create: `packages/core/native/validation.c`
- Create: `packages/core/native/fit_batch.h`
- Create: `packages/core/native/fit_batch.c`
- Modify: `packages/core/native/tests/test_habit_fit.c`
- Create: `apps/web/src/server/native/c-habit-fit-adapter.ts`
- Create: `apps/web/src/server/native/native-process.ts`
- Modify: `apps/web/src/server/habit-fit-engine.ts`
- Modify: `apps/web/src/server/model-fit-queue.ts`
- Create: `apps/web/test/c-habit-fit-adapter.test.ts`
- Create: `apps/web/test/native-process.test.ts`
- Create: `packages/core/scripts/benchmark-habit-fit-ipc.mjs`

**Interfaces:**
- `native-process.ts` implements bounded `spawn`, exact request/response text capture, SHA-256, frame limits, timeout/AbortSignal, process exit and error mapping.
- `c-habit-fit-adapter.ts` implements `NativeComputePort<CHabitFitRequest, CHabitFitResult>` from Task 1.
- `prepareExecutableHabitFit` selects an explicitly registered engine adapter; `c17` failure is an error, never a silent TS calculation.
- C17 covers rolling prediction, last/median/mean/EWMA/incumbent comparisons and time-block Bootstrap with fixed-seed reproducibility.

- [ ] **Step 1: Add failing numerical and failure-injection tests**

Compare every daily distribution, loss, parameter and final decision against the TS reference. Test missing binary, bad version, corrupted JSON, non-finite output, child kill, timeout, cancellation and thread budget. Assert old verified parameters and leases remain valid/consistent.

```ts
test("assigned C17 requests never fall back to TypeScript", async () => {
  const adapter = new CHabitFitAdapter({ binaryPath: missingBinary, expectedSha256: hash });
  await assert.rejects(() => adapter.run(validRequest, control), /NATIVE_BINARY_UNAVAILABLE/);
  assert.equal(tsReferenceCalls, 0);
});
```

- [ ] **Step 2: Verify RED**

Run adapter/process tests and C numerical tests. Expected: adapter is absent and rolling/Bootstrap entries are not implemented. The failure must be specific, not a skipped test.

- [ ] **Step 3: Implement batch migration and the process boundary**

Move rolling scoring and block Bootstrap with the same sampling/order rules. Run candidates in bounded parallel workers but reduce results by original candidate index. One Worker call carries the whole fit batch, not one process per observation or formula.

The Node adapter validates request/response DTOs, confirms engine version and SHA-256, captures exact text and hashes, and terminates only its own child on timeout/cancel. Store native trace on the job using Task 4 fields. Commit business results with the existing fencing transaction after the subprocess ends.

- [ ] **Step 4: Verify GREEN and measure actual costs**

Run C/Rust-independent tests, Web adapter tests and real Worker+DB cases. Benchmark pure C, IPC and Worker+DB for the same precision; report P50/P95/P99 when sample count supports it, CPU, throughput, peak RSS and serialization cost.

Expected: all numerical and fault tests PASS. Performance gate is evaluated from measurements, not assumed from pure C gains.

- [ ] **Step 5: Review the task**

Run the full core suite and relevant Web tests; inspect for any TS fallback or leaked child process. Record unresolved Linux/sanitizer limits explicitly. Do not commit.

---

### Task 7: Rust Library Boundary, Config Hash Verification and Native Trace

**Files:**
- Create: `packages/core/native-research/src/lib.rs`
- Modify: `packages/core/native-research/src/main.rs`
- Modify: `packages/core/native-research/src/protocol.rs`
- Modify: `packages/core/native-research/src/result.rs`
- Modify: `packages/core/native-research/src/registry.rs`
- Modify only boundary parsing in: `models/volatility.rs`, `models/dual.rs`, `models/fusion.rs`, `models/lagged.rs`
- Modify: `packages/core/native-research/src/mode_tests.rs`
- Modify: `packages/core/src/ai-native-research/types.ts`
- Modify: `packages/core/src/ai-native-research/validate.ts`
- Modify: `packages/core/test/ai-native-research-protocol.test.ts`
- Create: `apps/web/src/server/native/rust-research-adapter.ts`
- Create: `apps/web/test/rust-research-adapter.test.ts`

**Interfaces:**
- Rust lib exposes `pub fn handle_request_value(value: Value) -> Value` and `pub fn handle_request_bytes(bytes: &[u8]) -> Value`; CLI only reads/writes UTF-8 JSON Lines.
- Public config helper: `pub fn verify_config_hash(lock: &Map<String,Value>, core: &Value) -> Result<(), ModelError>`.
- Mismatch returns `INVALID_LOCKED_CONFIG` with reason `CONFIG_HASH_MISMATCH`.
- `describe` adds a separate pending metadata list; implemented `models` remains executable-only.
- TS `NativeExecutionTrace` comes from Task 1 and uses exact request/response bytes.

- [ ] **Step 1: Add failing hash, version and library tests**

For each mode with locked configuration, mutate a parameter while preserving the old hash, then mutate only the hash. Both must fail. Include key order, `1` versus `1.0`, Unicode, safe integer bounds and invalid/non-finite values. Do not delete or relax existing numeric fixtures.

```rust
#[test]
fn locked_config_rejects_a_stale_hash() {
    let mut input = valid_predict_input();
    input["locked"]["q"] = json!(0.02);
    input["locked"]["configHash"] = json!(ORIGINAL_Q_HASH);
    let error = run_payload(input).unwrap_err();
    assert_eq!(error.reason_codes, vec!["CONFIG_HASH_MISMATCH"]);
}
```

- [ ] **Step 2: Verify RED**

Run Rust tests and the TS adapter tests. Expected: current predict/score paths ignore the supplied hash and therefore fail the new assertions.

- [ ] **Step 3: Implement boundary-only corrections**

Extract existing envelope dispatch into lib without changing model math. At each locked-config parser, construct the exact same `locked_core` as select, recompute the existing canonical hash and compare the supplied string. Keep the existing algorithm/version for old fixtures; new records explicitly identify that hash algorithm.

Validate response identity against the original request in TS before accepting it. Hash the exact sent/received UTF-8 text and persist trace fields. Fixed binary path, `shell:false`, both 8 MiB limits, timeout/cancel and engine hash checks use the shared process implementation.

- [ ] **Step 4: Verify all numerical and protocol evidence remains valid**

Run:

```text
cargo build --release --locked --manifest-path packages/core/native-research/Cargo.toml
cargo test --locked --manifest-path packages/core/native-research/Cargo.toml
cargo clippy --locked --manifest-path packages/core/native-research/Cargo.toml --all-targets -- -D warnings
node --import tsx packages/core/scripts/ai-native-research-verify.mjs
python -B packages/core/scripts/ai-native-research-reference.py
python -B packages/core/scripts/ai-native-research-experiments.py
```

Expected: all previous checks plus new rejection tests PASS; synthetic recovery metrics remain unchanged unless a boundary defect is independently demonstrated and documented.

- [ ] **Step 5: Review the task**

Diff the numerical regions and confirm only lib/protocol/boundary parsing changed. Verify pending models are not registered as implemented. Do not commit.

---

### Task 8: A08 B06 Real Ability Measurement and Volatility Path

**Files:**
- Modify: `apps/web/src/server/quant-models.ts`
- Modify: `apps/web/src/server/model-engines.ts`
- Create: `apps/web/src/server/research/research-capabilities.ts`
- Create: `apps/web/src/server/research/research-planner.ts`
- Create: `apps/web/src/server/research/ability-research-repository.ts`
- Modify: `apps/web/src/server/ability-research-service.ts`
- Modify: `apps/web/src/server/model-fit-queue.ts`
- Modify: `apps/web/scripts/run-model-fit-jobs.ts`
- Modify: `apps/web/src/app/api/v1/measurement-evidence/route.ts`
- Modify: `apps/web/src/app/dashboard/measurement-evidence-panel.tsx`
- Modify: `apps/web/src/app/api/v1/assistant/evidence/route.ts`
- Create: `apps/web/test/ability-research-rust.test.ts`
- Create: `apps/web/test/measurement-evidence-research.test.ts`

**Interfaces:**
- Registry capability: `{ modelCode, modelVersion, role, status, mode, stages, engine, protocolVersion, schemaVersion, adoptionAllowed:false }`.
- Planner input contains only aggregate evidence/closed diagnostics and actual capabilities; planner output is `{ modelCode, mode, stage, rationale }` and is revalidated.
- Repository emits typed evidence DTOs with owner, task/rubric/calibration, available/observed times and `evidenceId+revision`.
- `measurement-evidence` GET reads persisted research projections; it never runs Rust synchronously.
- Existing `abilities` response remains; optional `research` carries the Rust result/trace summary.

- [ ] **Step 1: Add failing end-to-end and isolation cases**

Use real Rust, real Worker and isolated PostgreSQL. Cover four independent abilities, assisted-only evidence, evidence in only one ability, old/new rubric, new task, correction, deletion, missing calibration, unavailable AI and native failure.

```ts
test("Worker persists Rust measurement and owner reads the projection", async () => {
  await seedAbilityEvidence(db, owner, syntheticFourAbilityFixture);
  await runWorkerOnce({ databaseUrl: isolatedUrl, researchBinary: releaseBinary });
  const body = await measurementEvidenceFor(owner);
  assert.equal(body.research.modelCode, "ability-irt-research-v1");
  assert.equal(body.research.adoptionAllowed, false);
  assert.equal(body.research.output.abilities.length, 4);
  assert.equal(body.research.output.abilities[0].theta, null);
  assert.equal(await readOtherOwnerProjection(otherOwner), null);
});
```

- [ ] **Step 2: Verify RED**

Run focused tests. Expected: current service calls TS `studyAbilityVolatility`, registry marks research non-executable and no persisted Rust measurement projection exists.

- [ ] **Step 3: Implement the application chain**

Replace direct TS execution with repository -> evidence snapshot -> planner -> registered Rust adapter -> response validation -> fenced persistence. Keep the TS function as an independent reference test only.

The AI planner may select among real capabilities and propose a strategy, but deterministic gates enforce job type, model/mode/stage, data origin and budget. Without AI, the declared deterministic planner handles the same job without claiming an AI proposal.

Evidence POST/PATCH/DELETE enqueue or merge the real owner job after the appropriate transaction boundary. GET joins only matching model/version/input revision results and leaves the formal `ability-behavior-evidence-v1` baseline unchanged.

- [ ] **Step 4: Add the approved UI and verify GREEN**

Render `研究估计（不替代正式等级）`, scale/calibration, interval and evidence counts from `research`. Render the approved uncalibrated/failure strings only for those states. No extra controls.

Run focused real-DB/Rust tests, Web tests, `npm test`, typecheck and build. Expected: real Worker -> Rust -> DB -> owner read passes; other owners receive no rows; all research output remains non-adoptable.

- [ ] **Step 5: Review the task**

Verify the shipped path does not import the TS study as an execution fallback. Record engine/model versions, request/response hashes and input revision from the actual DB row. Do not commit.

---

### Task 9: A08 B10 Same-Person Habit–Ability Lagged Research and UI

**Files:**
- Create: `apps/web/src/server/research/habit-ability-research-repository.ts`
- Create: `apps/web/src/server/research/habit-ability-research-service.ts`
- Create: `apps/web/src/app/api/v1/research/habit-ability/route.ts`
- Create: `apps/web/src/app/dashboard/habit-ability-research-panel.tsx`
- Mount the new panel immediately after `MeasurementEvidencePanel` in `dashboard-client.tsx`; do not add a second trigger or modify the formal measurement card.
- Modify: `apps/web/src/app/dashboard/dashboard-client.tsx`
- Modify: `apps/web/src/server/model-fit-queue.ts`
- Create: `apps/web/test/habit-ability-research.test.ts`
- Create: `apps/web/test/habit-ability-route.test.mjs`

**Interfaces:**
- Repository pairs by server-authenticated owner, habit, ability and time window. It emits no raw notes or cross-owner rows.
- Rust model: `habit-ability-lag-v1`, mode `lagged`, stages `select/score`, `adoptionAllowed:false`.
- API returns baseline/enhanced RMSE, improvement, 95% interval, paired target/participant counts, lag/window, calibration and trace summary; absent pairing is explicit.

- [ ] **Step 1: Add failing temporal and owner-isolation tests**

Fixtures cover same-person pairing, another user's similarly dated records, future evidence, target self-exclusion, no pairs, interval crossing zero and negative improvement. Run the real Rust select then locked score path.

```ts
test("future and other-owner evidence cannot change a locked lagged result", async () => {
  const selected = await runLaggedSelect(baseFixture);
  const altered = await runLaggedSelect(withFutureAndOtherOwnerRows(baseFixture));
  assert.equal(altered.output.locked.configHash, selected.output.locked.configHash);
  const score = await runLaggedScore(selected.output.locked, futureScoringFixture);
  assert.equal(score.output.causalClaim, false);
});
```

- [ ] **Step 2: Verify RED**

Run focused tests. Expected: no application repository, Worker job type, API or UI exists; only the standalone Rust fixture is available.

- [ ] **Step 3: Implement the real chain**

Build typed pairings from owned habit reflections/events and work evidence. `availableAtMs` controls what the model may know; target tasks are excluded from their own practice features. Persist select and score with matching model/input revisions and hashes. Add a thin authenticated API and a single research panel.

Use exactly the approved association title/explanation, insufficient-pairing, interval-crossing and failure strings. Display actual baseline/enhanced RMSE, difference, interval and counts. Never translate an association into an ability-level change or causal claim.

- [ ] **Step 4: Verify GREEN with real Worker, DB and Rust**

Run focused integration plus existing multiuser and measurement tests. Expected: cross-owner reads/writes fail closed, future labels cannot alter locked configuration, no-pair and unclear outcomes remain explicit, formal ability baseline is unchanged.

- [ ] **Step 5: Review the task**

Inspect API authentication and SQL/Prisma owner predicates. Record synthetic-only scope and real paired-data absence. Do not commit.

---

### Task 10: A08 B02 Dual Habit, B04 Fusion and B08 Evidence Utility

**Files:**
- Create: `apps/web/src/server/research/dual-habit-research-service.ts`
- Create: `apps/web/src/server/research/prediction-fusion-service.ts`
- Create: `apps/web/src/server/research/evidence-utility-service.ts`
- Modify: `apps/web/src/server/model-fit-queue.ts`
- Modify: `apps/web/src/server/assistant-follow-up-gate.ts`
- Modify: `apps/web/src/app/dashboard/habit-growth-panel.tsx`
- Modify: `apps/web/src/app/dashboard/habit-model-fit-panel.tsx`
- Create: `apps/web/test/dual-habit-research.test.ts`
- Create: `apps/web/test/prediction-fusion-research.test.ts`
- Create: `apps/web/test/evidence-utility-research.test.ts`
- Modify: `apps/web/test/assistant-multi-client-compat.test.mjs`

**Interfaces:**
- B02: `habit-dual-v1 / dual`, select/predict/score; initiation and execution stay separate.
- B04: `stacking-time-v1 / fusion`, select/predict/score; candidate target IDs, scales, versions and generation times must align.
- B08: `evidence-utility-v1 / utility`, decide/score; output remains a proposal to the existing follow-up gate.
- No scheduler formula branches; dispatch uses capabilities and typed input builders.

- [ ] **Step 1: Add independent failing tests per model**

B02 covers same-day duplicates, late/deleted evidence and a missing dimension. B04 covers misaligned candidate sets, duplicate targets, insufficient windows, negative gain and future-label perturbation. B08 covers no consent, cooldown, zero information, unsupported posterior, no positive utility and independent extraction labels.

```ts
test("missing execution stays missing in the persisted dual research result", async () => {
  const result = await runDualThroughWorker(initiationOnlyFixture);
  assert.equal(result.output.dimensions.initiation.status, "OK");
  assert.equal(result.output.dimensions.execution.status, "INSUFFICIENT");
  assert.equal(result.adoptionAllowed, false);
});
```

- [ ] **Step 2: Verify RED**

Run each focused suite separately and record three RED results. Do not combine them into one failure that hides which model is missing.

- [ ] **Step 3: Implement three vertical integrations**

Add typed repositories/builders and persist each real Rust result through the common Worker/native port. B04 consumes only frozen out-of-sample prediction candidates and does not alter adoption. B08 first checks consent/cooldown and then passes the chosen proposal through the existing daily/durable-receipt/rejection gate.

Add only the approved dual/fusion explanatory copy and actual research results to existing panels. B08 adds no second UI question path and no dead settings.

- [ ] **Step 4: Verify GREEN and compatibility**

Run the three suites, assistant follow-up/authorization tests, multi-client static tests and real Worker+DB cases. Expected: all five delivered Rust models now have actual application call paths; pending four remain `UNSUPPORTED`; no result can become ACTIVE through these paths.

- [ ] **Step 5: Review the task**

Trace each model from public entry to Rust implementation, persistence and test. Record any mode that is executable but intentionally has no user-facing surface. Do not commit.

---

### Task 11: A09 Resource, Failure, Recovery, Replacement and Performance Matrix

**Files:**
- Create: `apps/web/scripts/acceptance-native.mjs`
- Create: `apps/web/scripts/acceptance-postgres-concurrency.mjs`
- Create: `apps/web/scripts/acceptance-recovery.mjs`
- Create: `apps/web/scripts/benchmark-v32.mjs`
- Create: `apps/web/scripts/acceptance-ai-provider.mjs`
- Create: `apps/web/test/model-replacement.test.ts`
- Create: `apps/web/test/native-fault-isolation.test.ts`
- Modify: `apps/web/package.json`
- Create: `docs/validation/v3.2/` result JSON/log files generated by the commands, with no fabricated entries.

**Interfaces:**
- `test:native:faults`, `test:db:concurrency`, `test:db:recovery`, `bench:v32` are reproducible local commands using only isolated resources.
- Model replacement runs two real adapters on the same scheduling/validation chain; default adoption remains false.
- Recovery uses `pg_dump`/`pg_restore` into a second isolated database and compares row counts, IDs, versions, statuses and hashes.

- [ ] **Step 1: Write failing orchestration assertions**

Require actual process IDs, exit states, child termination, old-token zero writes and unchanged last-valid parameters. Require two Worker processes, competing jobs, cancellation/revocation and queue recovery. Require replacement of a real adapter without scheduler formula edits.

```ts
test("killed native process cannot commit and does not block another job", async () => {
  const first = await runJobWithNativeFault("KILL_AFTER_START");
  const second = await runHealthyJob();
  assert.equal(first.terminalState, "RETRYABLE_FAILURE");
  assert.equal(first.oldLeaseWrites, 0);
  assert.equal(second.status, "DONE");
  assert.equal(second.chatProbe.available, true);
  assert.equal(second.previousVerifiedParametersChanged, false);
});
```

- [ ] **Step 2: Verify RED against missing enforcement**

Run the fault/concurrency/recovery commands. Expected: any absent monitor, recovery assertion or replacement hook fails explicitly. Do not convert unavailable Linux/device support into PASS.

- [ ] **Step 3: Implement only measured resource controls and recovery fixes**

Bound process count and native threads, monitor child RSS/CPU using OS-supported read-only metrics, and kill owned children on configured budget/timeout. Measure stop latency. Preserve fencing and previous verified state. Fix any transaction or recovery defect with its own regression test before rerunning the matrix.

- [ ] **Step 4: Run and retain the complete matrix**

Measure representative small/large workloads before concurrency. Record hardware, OS, toolchains, binary hashes, warmup/repeats, sample counts, determinism, P50/P95/P99 where estimable, CPU, throughput, peak RSS, IPC/serialization and queue/DB costs. Use fixed AI delay for chat-path load comparison; label it route-level if no real HTTP server is available.

Do not delete unfavorable results. State separately whether the 25% native end-to-end and 20% chat-regression targets passed, failed or could not be accepted.

- [ ] **Step 5: Run bounded AI-provider verification**

Run `acceptance-ai-provider.mjs` against the configured provider with at most two proposal/selection calls and two prediction-error-analysis calls. Verify that malformed or unavailable output cannot execute a proposal, that model choices come only from `describe`, and that feedback changes a subsequent proposal only through the authorization gate. Never print credentials or raw private notes; redact provider metadata and record the actual observed model/version and response status.

- [ ] **Step 6: Review the task**

Verify every started PostgreSQL/native process stopped and no production URL was used. Review actual result JSON rather than only console success. Do not commit.

---

### Task 12: A09 Documentation, Full Verification and Prompt-to-Artifact Audit

**Files:**
- Modify: `docs/architecture/README.md`
- Create: `docs/architecture/DATA_FLOW.md`
- Create: `docs/architecture/NATIVE_COMPUTE.md`
- Create: `docs/architecture/MODEL_UPGRADE.md`
- Create: `docs/architecture/ADR/0002-versioned-native-trace-and-config-hashes.md`
- Create: `docs/architecture/ADR/0003-forward-prediction-time-and-revision-invalidation.md`
- Modify: `docs/research/ai-native-v3/HANDOFF.md` with an appended V3.2 interface review; preserve original findings.
- Create: `docs/engineering/AI_NATIVE_KIMI_REPORT.md`
- Create: `docs/engineering/AI_NATIVE_INTEGRATION_REPORT.md`
- Create: `docs/architecture/V3_2_COMPLETION_AUDIT.md`

**Interfaces:**
- Every document links real public entries and verified line numbers current at report time.
- Model upgrade guide gives concrete add/replace/disable/rollback operations and commands without promising zero-change upgrades for new targets/UI.
- Completion audit maps every V3.2 A00–A09 requirement and every user supplemental item to evidence or an explicit unfinished/unacceptable-verification row.

- [ ] **Step 1: Write documentation from observed code and test evidence**

Document architecture, module ownership, dependency rules, data flow, cancellation/revocation/failure/rollback, native DTOs, versions, hashes, resource controls and error codes. Include a real path from one habit model and one ability model to implementation and tests.

Record all legacy violations and all remaining blockers. B03/B05/B07/B09 stay explicitly unimplemented. Research models remain `adoptionAllowed:false`; synthetic/public data are not described as independent real-product validation.

- [ ] **Step 2: Run the required verification commands in order**

```text
npm run db:generate
npm test
npm run typecheck
npm run test:boundaries --workspace @stepmark/web
npm run test:migrations --workspace @stepmark/web
npm run test:integration --workspace @stepmark/web
node --test apps/web/test/*.test.mjs
cargo test --locked --manifest-path packages/core/native-research/Cargo.toml
cargo clippy --locked --manifest-path packages/core/native-research/Cargo.toml --all-targets -- -D warnings
node --import tsx packages/core/scripts/ai-native-research-verify.mjs
python -B packages/core/scripts/ai-native-research-reference.py
python -B packages/core/scripts/ai-native-research-experiments.py
npm run build
```

Run database commands only through the isolated PostgreSQL environment. Run native fault, concurrency, recovery and benchmark commands from Task 11. Record exact pass/fail/skip counts and output locations. If `next-env.d.ts` changes during build, inspect and literally restore only that generated diff.

- [ ] **Step 3: Perform the completion audit**

Create a row for each explicit requirement: handoff reading/checksums, Rust source/interface/build/test/numerical/version review, AI/Worker/registry/DB/UI integration, module boundaries, independent tests/upgrades, JSON/hash traceability, C17/multi-process/multi-thread/resources/performance, isolated DB migration/concurrency/stress/transaction/recovery/isolation, pending models, AI-centric selection/optimization/error learning, research adoption gate, documentation and local-only delivery.

For each row cite a real file plus actual command output. Classify as `PASS`, `FAIL`, `NOT_IMPLEMENTED`, or `UNABLE_TO_VERIFY`. Do not use a passing manifest or aggregate test count as a substitute for uncovered rows.

- [ ] **Step 4: Reverify workspace integrity and process cleanup**

Run `git status --short`, `git rev-parse HEAD`, `git diff --check` and review the complete diff. Confirm no Qwen numerical algorithm was altered, no production DB was used, no test service remains running and no commit/push occurred. Restore only self-generated tracked-file noise by literal edits after inspecting it.

- [ ] **Step 5: Report the actual end state**

Summarize implemented and verified slices, failed metrics, `NOT_IMPLEMENTED` and `UNABLE_TO_VERIFY` items. The goal is complete only if the audit has no missing, incomplete or unverified required item; otherwise continue engineering work that is not blocked and leave an accurate residual list. Do not commit.

---

## Plan Self-Review

- Spec coverage: Tasks 1–4 cover A00–A05 and all three P0 defects; Tasks 5–6 cover C17 and native IPC; Tasks 7–10 cover Rust boundaries, hashes and all five delivered models; Task 11 covers concurrency, recovery, resource/failure/replacement/performance; Task 12 covers documents, commands and the full objective audit.
- Interface consistency: `NativeComputePort`, `NativeExecutionControl` and `NativeExecutionTrace` are defined once in Task 1 and reused by C/Rust tasks. Trace persistence fields precede native adapters. Rust model codes/modes/stages match the delivered `describe` contract.
- Scientific integrity: existing Python/Rust/Core evidence is rerun after boundary work. Synthetic recovery and negative/unclear results are retained. Pending and adoption gates are testable requirements, not documentation-only claims.
- Local-only adaptation: the usual per-task commit step is intentionally replaced by focused tests, full diff review and report evidence because the user explicitly prohibited commits and pushes.
