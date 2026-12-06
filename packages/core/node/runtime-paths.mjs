import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";

export const habitFitEngineVersion = "stepmark-habit-fit-c17-v1";
const executableSuffix = process.platform === "win32" ? ".exe" : "";
export const habitFitBinaryName = `${habitFitEngineVersion}${executableSuffix}`;
const researchBinaryName = `stepmark-research-engine${executableSuffix}`;
const sha256 = /^[0-9a-f]{64}$/u;

const unavailable = () => new Error("NATIVE_BINARY_UNAVAILABLE");

/** Read bounded, local operator/release metadata and emit a path-free error. */
export function readRuntimeManifest(path) {
  try {
    const file = statSync(path);
    if (!file.isFile() || file.size > 64 * 1024) throw unavailable();
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw unavailable();
    return value;
  } catch {
    throw unavailable();
  }
}

/**
 * Anchor lookup to a trusted module URL. Source identity uses workspace
 * markers so a copy without Git metadata retains the same layout.
 * @param {string | URL} [anchor]
 */
export function resolveRuntimePaths(anchor = import.meta.url) {
  for (let root = dirname(fileURLToPath(anchor)); ; root = dirname(root)) {
    const releaseManifest = join(root, "stepmark-runtime.json");
    if (existsSync(releaseManifest)) {
      const layout = readRuntimeManifest(releaseManifest);
      if (layout.version !== 1) throw unavailable();
      return {
        root,
        repositoryRoot: null,
        installRoot: root,
        envFiles: [join(root, "config", ".env")],
        layout
      };
    }
    if (
      existsSync(join(root, "package.json")) &&
      existsSync(join(root, "apps", "web", "package.json")) &&
      existsSync(join(root, "packages", "core", "package.json"))
    ) {
      return {
        root,
        repositoryRoot: root,
        installRoot: null,
        envFiles: [join(root, "apps", "web", ".env"), join(root, ".env")],
        layout: null
      };
    }
    if (root === dirname(root)) throw unavailable();
  }
}

/** Resolve trusted operator overrides from the source or install root. */
export function resolveOperatorPath(root, value) {
  if (
    typeof value !== "string" || !value.trim() || /[\u0000-\u001f<>"|?*]/u.test(value) ||
    (process.platform === "win32" && (
      /^[\\/](?![\\/][^\\/]+[\\/][^\\/])/u.test(value) ||
      /^[\\/]{2}[?.][\\/]/u.test(value) ||
      /^[a-z]:(?![\\/])/iu.test(value) ||
      value.replace(/^[a-z]:/iu, "").includes(":")
    ))
  ) throw unavailable();
  return resolve(root, value);
}

/** @param {string} root @param {unknown} value */
function releasePath(root, value) {
  if (typeof value !== "string" || isAbsolute(value)) throw unavailable();
  const path = resolveOperatorPath(root, value);
  const fromRoot = relative(root, path);
  if (!fromRoot || isAbsolute(fromRoot) ||
    fromRoot === ".." || fromRoot.startsWith(`..${sep}`)) throw unavailable();
  return path;
}

function sealedRelease(paths) {
  return Boolean(paths.layout && existsSync(join(paths.root, "stepmark-setup.json")));
}

/** @param {ReturnType<typeof resolveRuntimePaths>} paths @param {NodeJS.ProcessEnv} [env] */
export function resolveHabitFitManifest(paths, env = process.env) {
  if (env.HABIT_FIT_NATIVE_MANIFEST && !sealedRelease(paths)) {
    return resolveOperatorPath(paths.root, env.HABIT_FIT_NATIVE_MANIFEST);
  }
  if (paths.layout) return releasePath(paths.root, paths.layout.habitFitManifest);
  return join(paths.root, "packages", "core", "native", "bin", `${habitFitBinaryName}.manifest.json`);
}

/**
 * Manifests refer to a sibling binary. V1 builders wrote an absolute path;
 * keep its basename for portable use of those previously generated manifests.
 * @param {string} manifestPath
 * @param {unknown} binary
 */
export function resolveManifestSibling(manifestPath, binary) {
  if (typeof binary !== "string") throw unavailable();
  const legacyAbsolute = binary.startsWith("/") || /^[a-z]:[\\/]/iu.test(binary);
  const name = legacyAbsolute ? win32.basename(binary) : binary;
  if (!name || name === "." || name === ".." || /[\\/:\u0000-\u001f<>"|?*]/u.test(name)) {
    throw unavailable();
  }
  return join(dirname(manifestPath), name);
}

/** @param {ReturnType<typeof resolveRuntimePaths>} paths @param {NodeJS.ProcessEnv} [env] */
export function resolveWindowsResourceHost(paths, env = process.env) {
  const override = sealedRelease(paths) ? undefined : env.STEPMARK_NATIVE_RESOURCE_HOST;
  const overrideHash = sealedRelease(paths) ? undefined : env.STEPMARK_NATIVE_RESOURCE_HOST_SHA256;
  const released = paths.layout?.windowsResourceHost;
  if (released !== undefined && (
    !released || typeof released.binarySha256 !== "string" || !sha256.test(released.binarySha256)
  )) throw unavailable();
  if (override || overrideHash) {
    if (!override || typeof overrideHash !== "string" || !sha256.test(overrideHash)) throw unavailable();
    return { binaryPath: resolveOperatorPath(paths.root, override), expectedSha256: overrideHash };
  }
  if (paths.layout) {
    return { binaryPath: releasePath(paths.root, released?.binary), expectedSha256: released?.binarySha256 };
  }
  const binaryPath = join(
    paths.root, "node_modules", ".cache", "stepmark-server-manager", "StepMark-Native-Resource-Host.exe"
  );
  let expectedSha256;
  try {
    const pin = readFileSync(`${binaryPath}.sha256`, "ascii").trim();
    if (sha256.test(pin)) expectedSha256 = pin;
  } catch {}
  if (!expectedSha256) throw unavailable();
  return { binaryPath, expectedSha256 };
}

/** @param {ReturnType<typeof resolveRuntimePaths>} paths @param {NodeJS.ProcessEnv} [env] */
export function resolveResearchEngine(paths, env = process.env) {
  const released = paths.layout?.research;
  const override = sealedRelease(paths) ? undefined : env.RESEARCH_NATIVE_BINARY;
  const overrideHash = sealedRelease(paths) ? undefined : env.RESEARCH_NATIVE_SHA256;
  if (released !== undefined && (
    !released || released.protocolVersion !== 1 || released.schemaVersion !== 2 ||
    typeof released.engineVersion !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/iu.test(released.engineVersion) ||
    typeof released.binarySha256 !== "string" || !sha256.test(released.binarySha256)
  )) throw unavailable();
  const expectedSha256 = overrideHash ?? released?.binarySha256;
  if (typeof expectedSha256 !== "string" || !sha256.test(expectedSha256)) throw unavailable();
  const expectedEngineVersion = released?.engineVersion ?? "0.1.0";
  if (override) {
    return { binaryPath: resolveOperatorPath(paths.root, override), expectedSha256, expectedEngineVersion };
  }
  if (paths.layout) {
    return { binaryPath: releasePath(paths.root, released?.binary), expectedSha256, expectedEngineVersion };
  }
  const cargoTarget = env.CARGO_TARGET_DIR
    ? resolveOperatorPath(paths.root, env.CARGO_TARGET_DIR)
    : join(paths.root, "packages", "core", "native-research", "target");
  return {
    binaryPath: join(cargoTarget, "release", researchBinaryName),
    expectedSha256,
    expectedEngineVersion
  };
}
