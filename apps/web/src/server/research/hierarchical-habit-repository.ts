import { join, resolve } from "node:path";
import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { readDualHabitEvidenceSnapshot } from "./dual-habit-research-repository";
import {
  hierarchicalCalibration,
  type HierarchicalCalibration, type HierarchicalForecastJob
} from "./hierarchical-habit-input";
import { HIERARCHICAL_HABIT_MODEL as MODEL } from "./research-job-definitions";

type Repository = Pick<Prisma.TransactionClient, "habit" | "habitReflection" | "modelVersion" | "$queryRaw">;
type StudyRequest = Pick<HierarchicalForecastJob, "calibrationVersion" | "dimension" | "topics">;

export class HierarchicalHabitUnavailable extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export const HIERARCHICAL_REVIEW_LEVEL = "research_calibrated";

async function syntheticIsolation(db: Pick<Repository, "$queryRaw">) {
  try {
    const { STEPMARK_ISOLATED_SCRATCH_ROOT, DATABASE_URL, DIRECT_URL } = process.env;
    if (!STEPMARK_ISOLATED_SCRATCH_ROOT || !DATABASE_URL || DATABASE_URL !== DIRECT_URL) return false;
    const url = new URL(DATABASE_URL);
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/postgres" || url.username !== "stepmark" || !url.port) {
      return false;
    }
    const [identity] = await db.$queryRaw<Array<{ directory: string; database: string; host: string; port: number }>>`
      SELECT current_setting('data_directory') AS directory, current_database() AS database,
             host(inet_server_addr()) AS host, inet_server_port() AS port
    `;
    return identity?.database === "postgres" && identity.host === "127.0.0.1" &&
      identity.port === Number(url.port) && resolve(identity.directory) === resolve(join(STEPMARK_ISOLATED_SCRATCH_ROOT, "data"));
  } catch {
    return false;
  }
}

export async function readHierarchicalCalibration(
  db: Pick<Repository, "modelVersion" | "$queryRaw">,
  input: Pick<StudyRequest, "calibrationVersion" | "dimension"> & { asOfMs: number }
) {
  const entry = await db.modelVersion.findUnique({
    where: { code_version: { code: MODEL.code, version: MODEL.version } },
    select: { config: true, status: true, kind: true, createdAt: true }
  });
  const config = entry?.config as { hierarchicalCalibration?: unknown } | null;
  const parsed = hierarchicalCalibration.safeParse(config?.hierarchicalCalibration);
  if (
    !entry || entry.status !== "RESEARCH" || entry.kind !== "habit" ||
    entry.createdAt.getTime() > input.asOfMs || !parsed.success ||
    parsed.data.dimension !== input.dimension ||
    parsed.data.calibration.calibrationVersion !== input.calibrationVersion ||
    parsed.data.calibration.effectiveFromMs > input.asOfMs ||
    (parsed.data.dataOrigin === "synthetic" && !await syntheticIsolation(db))
  ) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_CALIBRATION_UNAVAILABLE");
  }
  return { profile: parsed.data, digest: sha256Text(canonicalJsonText(parsed.data)) };
}

export async function readHierarchicalTopics(
  db: Pick<Repository, "habit">,
  input: { ownerId: string; targetId: string; profile: HierarchicalCalibration; topicIds: string[]; asOfMs: number }
) {
  const { topicIds, ownerId, targetId, profile, asOfMs } = input;
  if (!topicIds.includes(targetId) || new Set(topicIds).size !== topicIds.length) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_TOPIC_MISMATCH");
  }
  const topics = await db.habit.findMany({
    where: {
      id: { in: topicIds }, userId: ownerId, archivedAt: null,
      associations: {
        some: {
          constructCode: profile.constructKey, evidenceLevel: HIERARCHICAL_REVIEW_LEVEL,
          updatedAt: { lte: new Date(asOfMs) }
        }
      }
    },
    select: { id: true, title: true }
  });
  if (topics.length !== topicIds.length) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_TOPIC_UNAVAILABLE");
  }
  const distinctTitles = new Set(topics.map(({ title }) => title.normalize("NFKC").toLowerCase().replace(/\s+/gu, "")));
  if (distinctTitles.size !== topics.length) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_DUPLICATE_TOPIC");
  }
  return topics;
}

export async function readHierarchicalStudy(
  db: Repository,
  input: StudyRequest & { ownerId: string; targetId: string; asOfMs: number }
) {
  const { profile, digest: calibrationDigest } = await readHierarchicalCalibration(db, input);
  await readHierarchicalTopics(db, {
    ...input, profile, topicIds: input.topics.map(({ habitId }) => habitId)
  });
  const topics = await Promise.all([...input.topics].sort((a, b) => a.habitId.localeCompare(b.habitId)).map(async (topic) => {
    const snapshot = await readDualHabitEvidenceSnapshot(db, {
      userId: input.ownerId, habitId: topic.habitId, asOfMs: input.asOfMs
    });
    const eligible = snapshot.ratings.filter((row) =>
      row.target === input.dimension && row.source === "self_report" && row.value !== null &&
      row.occurredAtMs >= profile.calibration.effectiveFromMs && row.reviewStatus !== "rejected"
    ).sort((a, b) => a.occurredAtMs - b.occurredAtMs || a.evidenceId.localeCompare(b.evidenceId));
    const position = new Map(eligible.map((row, index) => [row.evidenceId, index]));
    const transitions = new Map<string, HierarchicalForecastJob["topics"][number]["transitions"][number]["transition"]>();
    for (const annotation of topic.transitions) {
      const fromIndex = position.get(annotation.fromEvidenceId);
      const from = fromIndex === undefined ? undefined : eligible[fromIndex];
      const to = fromIndex === undefined ? undefined : eligible[fromIndex + 1];
      if (
        !from || !to || from.revision !== annotation.fromRevision ||
        to.evidenceId !== annotation.toEvidenceId || to.revision !== annotation.toRevision ||
        to.occurredAtMs <= from.occurredAtMs
      ) throw new HierarchicalHabitUnavailable("HIERARCHICAL_TRANSITION_STALE");
      transitions.set(annotation.fromEvidenceId, annotation.transition);
    }
    const seriesKey = `habit.${topic.habitId}`;
    const ratings = eligible.map((row) => ({
      ...row, seriesKey,
      // The native protocol uses none to exclude an unannotated pair.
      transition: transitions.get(row.evidenceId) ?? "none"
    }));
    return {
      topicKey: topic.habitId, seriesKey, dimension: input.dimension,
      constructKey: profile.constructKey, measurementVersion: profile.measurementVersion, compatible: true,
      parameters: profile.parameters, calibration: profile.calibration, incumbent: profile.incumbent, ratings
    };
  }));
  const target = topics.find(({ topicKey }) => topicKey === input.targetId)!;
  const observationCount = topics.reduce((total, topic) => total + topic.ratings.length, 0);
  if (observationCount > 1000) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_OBSERVATION_BUDGET_EXCEEDED");
  }
  return { topics, target, profile, calibrationDigest, evidenceDigest: sha256Text(canonicalJsonText(topics)) };
}

export async function readIndependentHierarchicalLabel(
  db: Pick<Repository, "habit" | "habitReflection">,
  input: {
    ownerId: string; habitId: string; dimension: string; asOfMs: number; issuedAtMs: number;
    target: { targetKey: string; targetFromMs: number; targetThroughMs: number };
  }
) {
  const { target } = input;
  if (input.asOfMs <= target.targetThroughMs) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_LABEL_WINDOW_OPEN");
  }
  const snapshot = await readDualHabitEvidenceSnapshot(db, {
    userId: input.ownerId, habitId: input.habitId, asOfMs: input.asOfMs,
    window: { fromMs: target.targetFromMs, throughMs: target.targetThroughMs, recordedAfterMs: input.issuedAtMs }
  });
  const matching = snapshot.ratings.filter((row) =>
    row.source === "self_report" && row.target === input.dimension && row.reviewStatus !== "rejected" &&
    row.availableAtMs > target.targetThroughMs && row.value !== null &&
    Number.isInteger(row.value) && row.value >= 0 && row.value <= 4
  );
  if (matching.length !== 1) {
    throw new HierarchicalHabitUnavailable(
      matching.length === 0 ? "HIERARCHICAL_LABEL_UNAVAILABLE" : "HIERARCHICAL_LABEL_AMBIGUOUS"
    );
  }
  const label = matching[0]!;
  return {
    id: label.evidenceId, revision: label.revision,
    dto: { targetKey: target.targetKey, actual: label.value!, labelAvailableAtMs: label.availableAtMs }
  };
}
