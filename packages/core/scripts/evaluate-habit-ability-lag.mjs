import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { estimateLaggedAssociation } from "../src/research-habit-ability.ts";

function argument(name, fallback = null) {
  const prefix = `--${name}=`;
  return (
    process.argv
      .slice(2)
      .find((value) => value.startsWith(prefix))
      ?.slice(prefix.length) ?? fallback
  );
}

const input = argument("input");
const rightsPath = argument("rights");
const output = argument("output", "docs/validation/evidence/habit-ability-lag.json");
const lagDays = Number(argument("lagDays", "7"));
const windowDays = Number(argument("windowDays", "7"));
if (!input || !rightsPath)
  throw new Error("usage: evaluate-habit-ability-lag --input=<csv> --rights=<json>");
const bytes = readFileSync(input);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const rights = JSON.parse(readFileSync(rightsPath, "utf8"));
if (!rights.source || !rights.license || rights.sha256 !== sha256) {
  throw new Error("dataset rights or SHA256 mismatch");
}
const lines = bytes.toString("utf8").trim().split(/\r?\n/u);
const header = lines[0].split(",").map((value) => value.trim());
const positions = Object.fromEntries(
  ["userId", "atMs", "practice", "ability"].map((name) => [name, header.indexOf(name)])
);
if (Object.values(positions).some((index) => index < 0))
  throw new Error("required CSV fields missing");
const rows = lines.slice(1).map((line, index) => {
  const cells = line.split(",");
  const row = {
    userId: cells[positions.userId]?.trim() ?? "",
    atMs: Number(cells[positions.atMs]),
    practice: Number(cells[positions.practice]),
    ability: Number(cells[positions.ability])
  };
  if (!row.userId || ![row.atMs, row.practice, row.ability].every(Number.isFinite)) {
    throw new Error(`invalid CSV row ${index + 2}`);
  }
  return row;
});
const result = estimateLaggedAssociation({ rows, lagDays, windowDays });
const report = {
  synthetic: false,
  source: rights.source,
  license: rights.license,
  sha256,
  rowCount: rows.length,
  lagDays,
  windowDays,
  result,
  limitations: [
    ...(rights.limitations ?? []),
    "Predictive association only; no causal effect of habits on ability is established."
  ]
};
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ok: true, output, result }, null, 2));
