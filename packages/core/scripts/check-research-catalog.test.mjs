import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { normalizeCatalog } from "./check-research-catalog.mjs";

const catalog = JSON.parse(
  readFileSync(
    new URL(
      "../../../docs/research/datasets/open-dataset-catalog-2026-11-28.json",
      import.meta.url
    ),
    "utf8"
  )
);

test("catalog normalizes every dataset into explicit rights and acquisition status", () => {
  const normalized = normalizeCatalog(catalog);
  assert.ok(normalized.datasets.length >= 10);
  for (const row of normalized.datasets) {
    assert.ok(row.id);
    assert.ok(row.sourceUrl.startsWith("https://"));
    assert.ok(["verified", "pending", "restricted", "unknown"].includes(row.licenseStatus));
    assert.ok(
      ["acquired", "remote_verified", "not_acquired", "synthetic"].includes(row.acquisitionStatus)
    );
    assert.ok(Array.isArray(row.fields));
    assert.ok(Array.isArray(row.limitations) && row.limitations.length > 0);
  }
});

test("catalog rejects missing sources and ambiguous records", () => {
  assert.throws(() => normalizeCatalog({ datasets: [{ id: "bad" }] }), /source/i);
  assert.throws(
    () => normalizeCatalog({ datasets: [{ id: "bad", source: "http://example.com" }] }),
    /https/i
  );
});
