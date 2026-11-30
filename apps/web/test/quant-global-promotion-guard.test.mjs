import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const persistence = read("../src/server/habit-model-fit-persistence.ts");
const service = read("../src/server/habit-model-fit-service.ts");

test("a passing personal fit cannot promote the global model registry", () => {
  for (const source of [persistence, service]) {
    assert.doesNotMatch(source, /modelVersion\.(update|updateMany|upsert)\s*\(/);
    assert.doesNotMatch(source, /modelVersion\s*:\s*\{[^}]*status\s*:\s*"ACTIVE"/);
  }
});

test("personal adoption writes stay scoped to the owner and subject", () => {
  assert.match(persistence, /personalModelParameter\.(createMany|updateMany)/);
  assert.match(persistence, /userId/);
  for (const scope of ["scopeType", "scopeId", "parameterKey", "modelVersionId"]) {
    assert.ok(persistence.includes(scope), `missing ${scope} in scoped parameter writes`);
  }
});
