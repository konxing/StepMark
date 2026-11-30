import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const script = fileURLToPath(new URL("./build-model-comparison.mjs", import.meta.url));
const evidence = fileURLToPath(new URL("../../../docs/validation/evidence", import.meta.url));

test("the comparison builder refuses to overwrite a different existing report without --force", () => {
  const out = mkdtempSync(join(tmpdir(), "stepmark-compare-"));
  try {
    const first = spawnSync(process.execPath, [script, evidence, out], { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    const markdownPath = join(out, "MODEL_COMPARISON_2026-11-29.md");
    const generated = readFileSync(markdownPath, "utf8");
    writeFileSync(markdownPath, "curated report that must not be lost\n");

    const blocked = spawnSync(process.execPath, [script, evidence, out], { encoding: "utf8" });
    assert.notEqual(blocked.status, 0, "a different existing report must block the write");
    assert.match(blocked.stderr, /REPORT_OVERWRITE_BLOCKED/);
    assert.equal(readFileSync(markdownPath, "utf8"), "curated report that must not be lost\n");

    const forced = spawnSync(process.execPath, [script, evidence, out, "--force"], {
      encoding: "utf8"
    });
    assert.equal(forced.status, 0, forced.stderr);
    assert.equal(readFileSync(markdownPath, "utf8"), generated);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
