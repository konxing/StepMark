import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const source = readFileSync(join(root, "src/app/api/v1/account/export/route.ts"), "utf8");
const schema = readFileSync(join(root, "prisma/schema.prisma"), "utf8");

test("account export includes every goal aggregate table with owner scoping", () => {
  for (const kind of [
    "goals",
    "goal_stages",
    "goal_progress_evidence",
    "goal_plan_revisions",
    "goal_links"
  ]) {
    assert.ok(source.includes(`"${kind}"`), `missing export kind ${kind}`);
  }
  assert.match(
    source,
    /goal:\s*\{\s*userId:\s*principal\.userId\s*\}/,
    "related rows must be owner scoped"
  );
});

test("account deletion cascades through the user to all goal data", () => {
  const goalBlock = schema.slice(schema.indexOf("model Goal {"));
  assert.match(
    goalBlock,
    /user\s+User\s+@relation\(fields: \[userId\], references: \[id\], onDelete: Cascade\)/
  );
  assert.match(schema, /goals\s+Goal\[\]/);
});
