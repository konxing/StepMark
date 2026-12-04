import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client.ts";
import { prepareAssistantPractice } from "../src/server/assistant-practice.ts";
import { readAssistantPersonalContext } from "../src/server/assistant-personal-context.ts";

const baseline = "229ae25b437f9d683a9fbe0a25c5fba94e87c984";
const localSource = new URL("../src/server/assistant-personal-context.ts", import.meta.url);
const beforeSource = execFileSync(
  "git",
  ["show", baseline + ":apps/web/src/server/assistant-personal-context.ts"],
  { encoding: "utf8" }
);
const compiled = ts.transpileModule(beforeSource, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText;
// Use the original pinned source with the current prerequisites on the same data and client.
const original = {};
new Function("require", "exports", compiled)(createRequire(localSource), original);

const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
const connectionString = process.env.DATABASE_URL;
const url = URL.parse(connectionString ?? "");
assert.ok(
  scratch &&
    connectionString === process.env.DIRECT_URL &&
    url?.hostname === "127.0.0.1" &&
    url.port &&
    url.pathname === "/postgres",
  "Run via with-isolated-postgres.mjs."
);
const db = new PrismaClient({
  adapter: new PrismaPg({ connectionString, max: 3 }),
  log: [{ emit: "event", level: "query" }]
});
let statements = 0;
db.$on("query", () => {
  statements += 1;
});
const [identity] = await db.$queryRaw`SELECT current_setting('data_directory') AS directory`;
assert.equal(realpathSync(identity.directory), realpathSync(join(scratch, "data")));

const { id: owner } = await db.user.create({ data: {} });
const bytes = (value) =>
  value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value), "utf8");
const quantile = (rows, fraction) =>
  [...rows].sort((a, b) => a - b)[Math.ceil(rows.length * fraction) - 1];
try {
  const goal = await db.goal.create({
    data: {
      userId: owner,
      title: "编译原理复习",
      goalType: "learning",
      progressMode: "staged",
      status: "ACTIVE"
    }
  });
  const habits = await Promise.all(
    ["晨读", "术语回忆"].map((prefix) =>
      db.habit.create({
        data: { userId: owner, title: prefix + "变式🎙️".repeat(31), action: "读后回忆并核对" }
      })
    )
  );
  await db.goalLink.createMany({
    data: habits.map(({ id }) => ({
      goalId: goal.id,
      targetId: id,
      targetType: "habit",
      role: "supports"
    }))
  });
  const practiceInput = {
    userId: owner,
    dimension: "thinking",
    title: "术语对照🎙️".repeat(20),
    question: "怎样确认是否理解？",
    nextAction: "形成解释🎙️".repeat(60),
    successCriteria: "可以核对🎙️".repeat(60),
    evidence: "我合上原文后可以复述🎙️".repeat(100),
    reflection: "用户自述 · AI 辅助。"
  };
  const pinned = await db.growthPractice.create({
    data: { ...practiceInput, requestId: randomUUID(), updatedAt: new Date(0) }
  });
  await db.growthPractice.createMany({
    data: Array.from({ length: 24 }, () => ({ ...practiceInput, requestId: randomUUID() }))
  });
  const goals = [
    {
      id: goal.id,
      title: goal.title,
      status: goal.status,
      revision: goal.revision,
      currentStage: "术语对照🎙️".repeat(20)
    }
  ];
  const body = {
    message: "讨论编译原理复习中的观察、表达、思维和预测",
    localDate: "2026-12-04",
    consentToAI: true,
    consentUserId: owner,
    selectedGoalId: goal.id,
    selectedPractice: { id: pinned.id, revision: pinned.revision },
    practiceScope: "conversation-v1",
    personalGrowthContext: "summary-v1"
  };
  const candidate = await prepareAssistantPractice(db, owner, body);
  const candidateBytes = bytes(candidate);
  assert.ok(candidateBytes <= 2048 && candidate.candidates[0].id === pinned.id);
  const modes = [original.readAssistantPersonalContext, readAssistantPersonalContext];
  const scores = [[], []];
  for (const version of modes) await version(db, owner, body, goals, habits, candidateBytes);
  const memoryBefore = process.memoryUsage();
  for (let index = 0; index < 24; index++) {
    for (const mode of index % 2 === 0 ? [0, 1] : [1, 0]) {
      const start = performance.now();
      const before = statements;
      const summary = await modes[mode](db, owner, body, goals, habits, candidateBytes);
      const ms = performance.now() - start;
      scores[mode].push({
        ms,
        statements: statements - before,
        bytes: bytes(summary),
        selected: Boolean(summary?.practices.some(({ id }) => id === pinned.id)),
        truncated: summary?.truncated === true
      });
    }
  }
  const summarize = (rows) => ({
    p50Ms: quantile(
      rows.map(({ ms }) => ms),
      0.5
    ),
    p95Ms: quantile(
      rows.map(({ ms }) => ms),
      0.95
    ),
    queries: [...new Set(rows.map((row) => row.statements))],
    payload: rows[0]
  });
  assert.ok(scores[1].every((row) => row.selected && candidateBytes + row.bytes <= 4096));
  const before = statements;
  assert.equal(
    await readAssistantPersonalContext(
      db,
      owner,
      { ...body, personalGrowthContext: undefined },
      goals,
      habits
    ),
    undefined
  );
  assert.equal(statements, before);
  console.log(
    JSON.stringify(
      {
        baseline,
        data: { goalCount: 1, habits: habits.length, practiceRows: 25 },
        samplesPerVersion: 24,
        candidateBytes,
        original: summarize(scores[0]),
        current: summarize(scores[1]),
        consentOffQueries: 0,
        providerCalls: 0,
        memoryBefore,
        memoryAfter: process.memoryUsage()
      },
      null,
      2
    )
  );
} finally {
  await db.user.delete({ where: { id: owner } });
  await db.$disconnect();
}
