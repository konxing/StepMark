import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";

const sourceRoot = resolve(import.meta.dirname, "../../..");
const outputArgument = process.argv[2];
const productVersion = process.argv[3];
if (process.platform !== "win32" || process.arch !== "x64" || process.argv.length !== 4 ||
    !outputArgument || !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/iu.test(productVersion)) {
  throw new Error("Usage: node deploy/windows/setup/seal-release.mjs <staged-release-directory> <product-version> (Windows x64)");
}
const release = resolve(outputArgument);
const inventoryName = "stepmark-setup.json";
if (!existsSync(join(release, "stepmark-runtime.json")) || existsSync(join(release, inventoryName))) {
  throw new Error("Expected a fresh staged release directory");
}

function digest(content) {
  return createHash("sha256").update(content).digest("hex");
}

function inventory(root, entries, { exclude = () => false, fileDigest = path => digest(readFileSync(path)) } = {}) {
  const files = {};
  function visit(path) {
    if (exclude(path)) return;
    const absolute = join(root, path);
    const info = lstatSync(absolute);
    if (info.isSymbolicLink()) throw new Error(`Package content must be portable: ${path}`);
    if (info.isDirectory()) {
      for (const child of readdirSync(absolute)) visit(`${path}/${child}`);
    } else if (info.isFile()) {
      if (Object.hasOwn(files, path)) throw new Error(`Duplicate package file: ${path}`);
      files[path] = fileDigest(absolute);
    } else {
      throw new Error(`Unsupported package file: ${path}`);
    }
  }
  for (const entry of entries) visit(entry);
  return Object.fromEntries(Object.keys(files).sort().map(path => [path, files[path]]));
}

// npm workspaces install junctions that include an absolute build-host path.
// Re-create only the runtime workspace packages as physical directories.
for (const [name, from] of [["contracts", "packages/contracts"], ["core", "packages/core"], ["web", "apps/web"]]) {
  const link = join(release, "node_modules", "@stepmark", name);
  const workspace = join(release, from);
  if (!lstatSync(link).isSymbolicLink() || realpathSync(link) !== realpathSync(workspace)) {
    throw new Error(`Unexpected npm workspace layout: ${name}`);
  }
  unlinkSync(link);
  if (name !== "web") cpSync(workspace, link, { recursive: true, errorOnExist: true });
}

const required = [
  "apps/web/.next/BUILD_ID", "apps/web/.next/build-manifest.json", "apps/web/src/generated/prisma/client.ts",
  "apps/web/prisma.config.ts", "apps/web/prisma/schema.prisma", "apps/web/prisma/seed.ts",
  "apps/web/prisma/original-logic-bank-v1.json",
  "apps/web/scripts/create-local-account.ts", "apps/web/scripts/check-ai.ts", "deploy/windows/setup/database-schema.json",
  "apps/web/scripts/model-fit-worker-maintenance.mjs", "apps/web/scripts/prune-expired.mjs",
  "deploy/windows/site-configuration.mjs",
  "node_modules/prisma/build/index.js", "node_modules/@prisma/engines/schema-engine-windows.exe",
  "runtime/node/node.exe", "runtime/node/LICENSE", "StepMark-Server-Manager.exe"
];
for (const path of required) if (!lstatSync(join(release, path)).isFile()) throw new Error(`Missing required release file: ${path}`);
const nextOutput = JSON.parse(readFileSync(join(release, "apps/web/.next/required-server-files.json"), "utf8"));
if (nextOutput.config?.experimental?.isrFlushToDisk !== false) {
  throw new Error("Setup Web assets require STEPMARK_SETUP_BUILD=1 to keep immutable content separate from runtime cache");
}

// The authenticated roots let Setup detect additional inputs as well as edited or missing files.
const sourceRoots = [
  "package.json", "package-lock.json", "tsconfig.base.json", "apps/web/package.json", "apps/web/tsconfig.json",
  "apps/web/next.config.ts", "apps/web/prisma.config.ts", "apps/web/prisma", "apps/web/public",
  "apps/web/src", "apps/web/scripts/create-local-account.ts", "apps/web/scripts/check-database.mjs", "apps/web/scripts/check-ai.ts",
  "apps/web/scripts/run-model-fit-jobs.ts", "apps/web/scripts/runtime-resource-snapshot.mjs", "apps/web/scripts/production-preflight.mjs",
  "apps/web/scripts/model-fit-worker-maintenance.mjs", "apps/web/scripts/prune-expired.mjs",
  "packages/core/package.json", "packages/core/node", "packages/core/src", "packages/core/native", "packages/core/native-research",
  "packages/core/scripts/build-habit-fit-c.mjs", "packages/contracts/package.json", "packages/contracts/tsconfig.json", "packages/contracts/src",
  "deploy/windows/ServerManager.cs", "deploy/windows/OwnedServiceProcess.cs", "deploy/windows/SetupHandoff.cs",
  "deploy/windows/NativeResourceHost.cs", "deploy/windows/build-manager.ps1", "deploy/windows/build-release.mjs",
  "deploy/windows/start-site.mjs", "deploy/windows/service-lifetime.mjs", "deploy/windows/site-configuration.mjs",
  "deploy/windows/create-local-account.ps1", "deploy/windows/setup/database-schema.sql", "deploy/windows/setup/database-schema.json"
];
if (existsSync(join(release, "client", "stepmark-client.json"))) {
  sourceRoots.push("apps/desktop/ui", "apps/desktop/src-tauri/src", "apps/desktop/src-tauri/icons",
    "apps/desktop/src-tauri/capabilities", "apps/desktop/src-tauri/build.rs", "apps/desktop/src-tauri/Cargo.toml",
    "apps/desktop/src-tauri/Cargo.lock", "apps/desktop/src-tauri/tauri.conf.json");
}
const sourceFormat = "utf8-crlf-v1";
const sourceTextExtensions = [".c", ".cjs", ".cs", ".css", ".h", ".html", ".js", ".json", ".jsx", ".lock", ".md",
  ".mjs", ".prisma", ".ps1", ".rs", ".sql", ".svg", ".toml", ".ts", ".tsx", ".txt", ".xml", ".yaml", ".yml"];
const sourceTextLimit = 32 * 1024 * 1024;
const sourceDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const sourceFiles = inventory(sourceRoot, sourceRoots, {
  exclude: path => /^(?:apps\/web\/src\/generated|packages\/core\/native\/bin|packages\/core\/native-research\/target)(?:\/|$)/u.test(path),
  fileDigest(path) {
    const bytes = readFileSync(path);
    if (!sourceTextExtensions.includes(extname(path).toLowerCase())) return digest(bytes);
    if (bytes.length > sourceTextLimit) throw new Error("Source text file exceeds the fingerprint size limit");
    return digest(sourceDecoder.decode(bytes).replaceAll("\r\n", "\n"));
  }
});
const sourceFingerprint = digest(Object.entries(sourceFiles).map(([path, hash]) => `${hash}  ${path}\n`).join(""));
const releaseEntries = readdirSync(release).filter(path => path !== "config");
const files = inventory(release, releaseEntries);
const document = JSON.stringify({
  version: 1, productVersion, sourceFormat, sourceRoots, sourceTextExtensions, sourceFingerprint, sourceFiles,
  nodeVersion: "24.14.1", platform: "win32", arch: "x64", files
}, null, 2) + "\n";
writeFileSync(join(release, inventoryName), document, { flag: "wx" });
process.stdout.write(digest(document) + "\n");
