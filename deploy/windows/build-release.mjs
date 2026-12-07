import { createHash } from "node:crypto";
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  readRuntimeManifest, resolveHabitFitManifest, resolveManifestSibling,
  resolveResearchEngine, resolveRuntimePaths, resolveWindowsResourceHost
} from "../../packages/core/node/runtime-paths.mjs";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const outputArgument = process.argv.find((value) => value.startsWith("--output="));
if (process.argv.length !== 3 || !outputArgument) {
  throw new Error("Usage: node deploy/windows/build-release.mjs --output=<new-directory>");
}
const output = resolve(outputArgument.slice("--output=".length));
if (!outputArgument.slice("--output=".length).trim() || existsSync(output)) {
  throw new Error("Release output must be a new directory");
}

const paths = resolveRuntimePaths(import.meta.url);
const habitManifestPath = resolveHabitFitManifest(paths);
const habitManifest = readRuntimeManifest(habitManifestPath);
const habitBinary = resolveManifestSibling(habitManifestPath, habitManifest.binary);
const research = resolveResearchEngine(paths);
const resourceHost = resolveWindowsResourceHost(paths);
const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const habitSha256 = digest(habitBinary);
const researchSha256 = digest(research.binaryPath);
const resourceHostSha256 = digest(resourceHost.binaryPath);
if (
  habitSha256 !== habitManifest.binarySha256 ||
  researchSha256 !== research.expectedSha256 ||
  resourceHostSha256 !== resourceHost.expectedSha256
) throw new Error("Refusing to package a native binary with a mismatched SHA-256 pin");

function copyFile(relativePath, from = join(sourceRoot, relativePath), to = join(output, relativePath)) {
  if (!lstatSync(from).isFile()) throw new Error(`Release input is not a file: ${relativePath}`);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

function copyTree(relativePath, exclude) {
  const from = join(sourceRoot, relativePath);
  cpSync(from, join(output, relativePath), {
    recursive: true,
    dereference: relativePath === "apps/web/.next",
    filter(source) {
      const child = source.slice(from.length).replaceAll("\\", "/").replace(/^\//u, "");
      if (exclude?.(child)) return false;
      if (lstatSync(source).isSymbolicLink()) {
        const target = relative(join(sourceRoot, "node_modules"), realpathSync(source));
        if (!target || target === ".." || target.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(target)) {
          throw new Error(`Release input contains an external symbolic link: ${relativePath}`);
        }
      }
      return true;
    }
  });
}

const habitReleaseManifest = "resources/habit-fit/manifest.json";
const habitReleaseBinary = `resources/habit-fit/${basename(habitBinary)}`;
const researchReleaseBinary = `resources/research/${basename(research.binaryPath)}`;
const resourceReleaseBinary = `resources/windows/${basename(resourceHost.binaryPath)}`;
let created = false;
try {
  mkdirSync(output, { recursive: false });
  created = true;
  for (const path of ["package.json", "package-lock.json", "tsconfig.base.json"]) copyFile(path);
  for (const path of [
    "apps/web/package.json", "apps/web/tsconfig.json", "apps/web/next-env.d.ts",
    "apps/web/next.config.ts", "apps/web/scripts/run-model-fit-jobs.ts",
    "apps/web/scripts/model-fit-worker-maintenance.mjs", "apps/web/scripts/prune-expired.mjs",
    "apps/web/scripts/create-local-account.ts", "apps/web/scripts/check-database.mjs",
    "apps/web/scripts/check-ai.ts", "apps/web/prisma.config.ts", "apps/web/prisma/seed.ts",
    "apps/web/prisma/original-logic-bank-v1.json",
    "apps/web/scripts/runtime-resource-snapshot.mjs",
    "apps/web/scripts/production-preflight.mjs", "apps/web/prisma/schema.prisma",
    "packages/core/package.json", "packages/core/node/runtime-paths.mjs",
    "packages/contracts/package.json", "packages/contracts/tsconfig.json"
  ]) copyFile(path);
  copyTree("apps/web/src", (path) => /(?:^|\/)(?:__tests__|fixtures)(?:\/|$)|\.test\.[^/]+$/u.test(path));
  copyTree("apps/web/public");
  copyTree("apps/web/prisma/migrations");
  copyTree("apps/web/.next", (path) =>
    /^(?:cache|dev|diagnostics|types)(?:\/|$)/u.test(path) || path === "trace" || path === "trace-build");
  copyTree("packages/core/src", (path) => /(?:^|\/)fixtures(?:\/|$)|\.test\.[^/]+$/u.test(path));
  copyTree("packages/contracts/src");
  for (const path of [
    "deploy/windows/start-site.mjs", "deploy/windows/service-lifetime.mjs", "deploy/windows/site-configuration.mjs",
    "deploy/windows/create-local-account.ps1",
    "deploy/windows/setup/database-schema.sql", "deploy/windows/setup/database-schema.json"
  ]) copyFile(path);
  copyFile(habitReleaseBinary, habitBinary);
  copyFile(researchReleaseBinary, research.binaryPath);
  copyFile(resourceReleaseBinary, resourceHost.binaryPath);
  writeFileSync(join(output, habitReleaseManifest), JSON.stringify({
    engineVersion: habitManifest.engineVersion,
    protocolVersion: habitManifest.protocolVersion,
    binary: basename(habitBinary),
    binarySha256: habitSha256,
    platform: habitManifest.platform,
    arch: habitManifest.arch
  }, null, 2) + "\n");
  writeFileSync(join(output, "stepmark-runtime.json"), JSON.stringify({
    version: 1,
    habitFitManifest: habitReleaseManifest,
    research: {
      binary: researchReleaseBinary,
      binarySha256: researchSha256,
      engineVersion: research.expectedEngineVersion,
      protocolVersion: 1,
      schemaVersion: 2
    },
    windowsResourceHost: {
      binary: resourceReleaseBinary,
      binarySha256: resourceHostSha256
    }
  }, null, 2) + "\n");
  mkdirSync(join(output, "config"));
  process.stdout.write(`StepMark Windows release assembled at ${output}\n`);
} catch (error) {
  if (created) rmSync(output, { recursive: true, force: true });
  throw error;
}
