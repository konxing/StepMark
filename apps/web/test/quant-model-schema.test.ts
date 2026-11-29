import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { getDb } from "../src/server/db";

const db = getDb();

test("model versions default to research and personal parameters cascade with the user", async () => {
  const owner = await db.user.create({ data: {}, select: { id: true } });
  let modelId = "";
  try {
    const model = await db.modelVersion.create({
      data: { code: "test-model", version: randomUUID(), kind: "habit", config: {} },
      select: { id: true, status: true }
    });
    modelId = model.id;
    assert.equal(model.status, "RESEARCH");
    const parameter = await db.personalModelParameter.create({
      data: {
        userId: owner.id,
        scopeType: "habit",
        scopeId: randomUUID(),
        modelVersionId: model.id,
        parameterKey: "alpha",
        value: 0.1,
        status: "CANDIDATE"
      }
    });
    assert.equal(parameter.evidenceCount, 0);
    const snapshot = await db.quantStateSnapshot.create({
      data: {
        userId: owner.id,
        subjectType: "habit",
        subjectId: parameter.scopeId,
        modelVersionId: model.id,
        state: { mean: 2, variance: 0.2 }
      }
    });
    assert.equal(snapshot.staleAt, null);
    await db.user.delete({ where: { id: owner.id } });
    assert.equal(await db.personalModelParameter.count({ where: { modelVersionId: model.id } }), 0);
    assert.equal(await db.quantStateSnapshot.count({ where: { modelVersionId: model.id } }), 0);
  } finally {
    await db.user.deleteMany({ where: { id: owner.id } });
    if (modelId) await db.modelVersion.deleteMany({ where: { id: modelId } });
  }
});
