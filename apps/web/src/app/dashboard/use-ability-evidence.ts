import { useCallback, useEffect, useState } from "react";
import type { AbilityEvidenceState } from "@stepmark/core";
import type { MeasurementEvidence } from "./measurement-evidence-panel";

type Mode = "summary" | "complete";
export type AbilityReadStatus = "loading" | "ready" | "failed";
type Snapshot = {
  userId: string;
  revision: number;
  abilities: AbilityEvidenceState[];
  detail: MeasurementEvidence | null;
};

export function useAbilityEvidence(userId: string, mode: Mode | null) {
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [request, setRequest] = useState<{
    userId: string;
    mode: Mode;
    revision: number;
    status: AbilityReadStatus;
  } | null>(null);
  const refresh = useCallback(() => setRevision((current) => current + 1), []);
  const current = snapshot?.userId === userId ? snapshot : null;
  const requestMode = mode === "summary" && current?.revision === revision ? null : mode;

  useEffect(() => {
    window.addEventListener("stepmark-work-evidence-changed", refresh);
    return () => window.removeEventListener("stepmark-work-evidence-changed", refresh);
  }, [refresh]);

  useEffect(() => {
    if (!requestMode) return;
    const controller = new AbortController();
    const key = { userId, mode: requestMode, revision };
    setRequest({ ...key, status: "loading" });

    const endpoint = requestMode === "summary"
      ? "/api/v1/measurement-evidence?view=summary"
      : "/api/v1/measurement-evidence";

    void fetch(endpoint, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (response.status === 401 && !controller.signal.aborted) setSnapshot(null);
        if (!response.ok) throw new Error("MEASUREMENT_EVIDENCE_UNAVAILABLE");
        if (requestMode === "complete") {
          const { abilities, ...detail } = await response.json() as MeasurementEvidence & {
            abilities: AbilityEvidenceState[];
          };
          if (!controller.signal.aborted) setSnapshot({ userId, revision, abilities, detail });
        } else {
          const { abilities } = await response.json() as { abilities: AbilityEvidenceState[] };
          if (!controller.signal.aborted) setSnapshot((previous) => ({
            userId, revision, abilities, detail: previous?.userId === userId ? previous.detail : null
          }));
        }
        if (!controller.signal.aborted) setRequest({ ...key, status: "ready" });
      })
      .catch(() => {
        if (!controller.signal.aborted) setRequest({ ...key, status: "failed" });
      });
    return () => controller.abort();
  }, [requestMode, revision, userId]);

  const status = !requestMode
    ? "ready"
    : request?.userId === userId && request.mode === requestMode && request.revision === revision
      ? request.status
      : "loading";
  return {
    abilities: current?.abilities ?? null,
    detail: current?.detail ?? null,
    status,
    refresh
  };
}
