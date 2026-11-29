import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { compareForgettingCurves } from "../src/research-half-life.ts";

function argument(name) {
  const prefix = `--${name}=`;
  return (
    process.argv
      .slice(2)
      .find((value) => value.startsWith(prefix))
      ?.slice(prefix.length) ?? null
  );
}

const input = argument("input");
const rightsPath = argument("rights");
const output = argument("output") ?? "docs/validation/evidence/half-life-evaluation.json";
if (!input || !rightsPath)
  throw new Error("usage: evaluate-half-life --input=<csv> --rights=<json> --output=<json>");
const bytes = readFileSync(input);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const rights = JSON.parse(readFileSync(rightsPath, "utf8"));
if (!rights.source || !rights.license || rights.sha256 !== sha256) {
  throw new Error("dataset rights or SHA256 mismatch");
}
const lines = bytes.toString("utf8").trim().split(/\r?\n/u);
if (lines.length < 2) throw new Error("empty dataset");
const header = lines[0].split(",").map((value) => value.trim());
const itemIndex = header.indexOf("itemId");
const elapsedIndex = header.indexOf("elapsedMs");
const correctIndex = header.indexOf("correct");
if (itemIndex < 0 || elapsedIndex < 0 || correctIndex < 0)
  throw new Error("required CSV fields missing");
const observations = lines.slice(1).map((line, index) => {
  const cells = line.split(",");
  const elapsedMs = Number(cells[elapsedIndex]);
  const raw = cells[correctIndex]?.trim().toLowerCase();
  if (
    !cells[itemIndex] ||
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0 ||
    !["true", "false", "1", "0"].includes(raw ?? "")
  ) {
    throw new Error(`invalid CSV row ${index + 2}`);
  }
  return { itemId: cells[itemIndex], elapsedMs, correct: raw === "true" || raw === "1" };
});
if (new Set(observations.map((row) => row.itemId)).size < 1) throw new Error("no item records");
const comparison = compareForgettingCurves(observations, {
  minHalfLifeMs: 86_400_000,
  maxHalfLifeMs: 90 * 86_400_000,
  gridSize: 120
});
const report = {
  synthetic: false,
  source: rights.source,
  license: rights.license,
  sha256,
  sampleCount: observations.length,
  itemCount: new Set(observations.map((row) => row.itemId)).size,
  comparison,
  limitations: rights.limitations ?? []
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ok: true, output, sampleCount: report.sampleCount }, null, 2));
