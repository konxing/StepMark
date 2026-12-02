import {
  habitFitEngineVersion,
  readRuntimeManifest,
  resolveHabitFitManifest,
  resolveManifestSibling,
  resolveRuntimePaths
} from "@stepmark/core/node/runtime-paths";
import type { HabitFitRuntime } from "../habit-model-fit-service";
import type { WorkerConfig } from "../model-fit-worker-config";
import { CHabitFitAdapter } from "./c-habit-fit-adapter";

export type HabitFitRuntimeConfig = Pick<
  WorkerConfig,
  "habitEngine" | "fitTimeoutMs" | "computeThreads" | "memoryBudgetMb"
>;

export function readHabitFitRuntime(
  config: HabitFitRuntimeConfig,
  paths?: ReturnType<typeof resolveRuntimePaths>
): HabitFitRuntime | undefined {
  if (config.habitEngine === "ts") return undefined;
  const manifestPath = resolveHabitFitManifest(paths ?? resolveRuntimePaths(import.meta.url));
  const manifest = readRuntimeManifest(manifestPath);
  if (
    manifest.engineVersion !== habitFitEngineVersion ||
    manifest.protocolVersion !== 1 ||
    typeof manifest.binary !== "string" ||
    typeof manifest.binarySha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(manifest.binarySha256)
  ) {
    throw new Error("NATIVE_BINARY_UNAVAILABLE");
  }
  const binaryPath = resolveManifestSibling(manifestPath, manifest.binary);
  return {
    native: new CHabitFitAdapter({ binaryPath, expectedSha256: manifest.binarySha256 }),
    control: {
      timeoutMs: config.fitTimeoutMs,
      maxThreads: config.computeThreads,
      memoryBudgetMb: config.memoryBudgetMb
    }
  };
}
