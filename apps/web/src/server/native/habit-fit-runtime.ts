import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import type { HabitFitRuntime } from "../habit-model-fit-service";
import type { WorkerConfig } from "../model-fit-worker-config";
import { CHabitFitAdapter } from "./c-habit-fit-adapter";

export type HabitFitRuntimeConfig = Pick<
  WorkerConfig,
  "habitEngine" | "fitTimeoutMs" | "computeThreads" | "memoryBudgetMb"
>;

export function readHabitFitRuntime(
  config: HabitFitRuntimeConfig
): HabitFitRuntime | undefined {
  if (config.habitEngine === "ts") return undefined;
  const engineVersion = "stepmark-habit-fit-c17-v1";
  const manifestPath = process.env.HABIT_FIT_NATIVE_MANIFEST
    ? resolve(process.env.HABIT_FIT_NATIVE_MANIFEST)
    : resolve(
        import.meta.dirname,
        `../../../../../packages/core/native/bin/${engineVersion}${process.platform === "win32" ? ".exe" : ""}.manifest.json`
      );
  let manifest: {
    engineVersion?: unknown;
    protocolVersion?: unknown;
    binary?: unknown;
    binarySha256?: unknown;
  };
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    throw new Error("NATIVE_BINARY_UNAVAILABLE");
  }
  if (
    manifest.engineVersion !== engineVersion ||
    manifest.protocolVersion !== 1 ||
    typeof manifest.binary !== "string" ||
    typeof manifest.binarySha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(manifest.binarySha256)
  ) {
    throw new Error("NATIVE_BINARY_UNAVAILABLE");
  }
  const binaryPath = resolve(dirname(manifestPath), basename(manifest.binary));
  return {
    native: new CHabitFitAdapter({ binaryPath, expectedSha256: manifest.binarySha256 }),
    control: {
      timeoutMs: config.fitTimeoutMs,
      maxThreads: config.computeThreads,
      memoryBudgetMb: config.memoryBudgetMb
    }
  };
}
