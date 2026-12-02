import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  habitFitBinaryName,
  habitFitEngineVersion as engineVersion,
  resolveRuntimePaths
} from "../node/runtime-paths.mjs";

const { repositoryRoot } = resolveRuntimePaths(import.meta.url);
if (!repositoryRoot) throw new Error("C17_BUILD_SOURCE_REQUIRED");
const nativeRoot = "packages/core/native";
const extension = process.platform === "win32" ? ".exe" : "";
const outputArgument = process.argv.find((value) => value.startsWith("--output="));
const binary = outputArgument
  ? resolve(process.cwd(), outputArgument.slice("--output=".length))
  : resolve(repositoryRoot, nativeRoot, "bin", habitFitBinaryName);
const testBinary = resolve(dirname(binary), `${engineVersion}-tests${extension}`);
const runTests = process.argv.includes("--test");
const runSanitizers = process.argv.includes("--sanitize");
const common = [
  "-std=c17",
  "-O2",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-fstack-protector-strong",
  `-I${nativeRoot}/include`,
  `-I${nativeRoot}`
];
const numericSources = ["habit_fit.c", "validation.c", "fit_batch.c", "runtime.c"].map((name) => `${nativeRoot}/${name}`);
const applicationSources = [`${nativeRoot}/main.c`, `${nativeRoot}/protocol.c`, ...numericSources];
const buildEnvironment = {};
for (const key of ["PATH", "SystemRoot", "SystemDrive", "windir", "TEMP", "TMP", "TMPDIR", "PATHEXT", "ComSpec"]) {
  if (process.env[key]) buildEnvironment[key] = process.env[key];
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    shell: false,
    cwd: repositoryRoot,
    env: buildEnvironment,
    windowsHide: true,
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
    ...options
  });
  if (result.error) throw result.error;
  return result;
}

function compilerOutput(path) {
  const local = relative(repositoryRoot, path);
  return isAbsolute(local) ? path : local;
}

function compile(output, sources, extra = []) {
  const args = [...common, ...extra, ...sources, "-o", compilerOutput(output), "-lm"];
  if (process.platform !== "win32") args.push("-pthread");
  const result = run("gcc", args);
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout || "C17 compilation failed\n");
    process.exit(3);
  }
  return args;
}

mkdirSync(dirname(binary), { recursive: true });
const toolchain = run("gcc", ["--version"]);
if (toolchain.status !== 0) {
  process.stderr.write("GCC with C17 support is required\n");
  process.exit(2);
}
const compileArgs = compile(binary, applicationSources);
const describe = run(binary, [], {
  cwd: dirname(binary),
  input: `${JSON.stringify({ protocolVersion: 1, requestId: 1, operation: "describe" })}\n`
});
if (describe.status !== 0) {
  process.stderr.write(describe.stderr || describe.stdout || "describe failed\n");
  process.exit(4);
}
const description = JSON.parse(describe.stdout.trim());
if (
  description.ok !== true ||
  description.protocolVersion !== 1 ||
  description.engineVersion !== engineVersion
) {
  throw new Error(`unexpected describe response: ${describe.stdout}`);
}

const sanitizerResults = {};
if (runSanitizers) {
  const testSources = [
    `${nativeRoot}/tests/test_habit_fit.c`,
    `${nativeRoot}/protocol.c`,
    ...numericSources
  ];
  for (const [name, flag] of [["address", "address"], ["undefinedBehavior", "undefined"]]) {
    const sanitizerBinary = resolve(dirname(binary), `${engineVersion}-${name}${extension}`);
    const args = [
      ...common.filter((value) => value !== "-O2"),
      "-O1",
      "-g",
      `-fsanitize=${flag}`,
      "-DSM_RUNTIME_TESTING",
      ...testSources,
      "-o",
      compilerOutput(sanitizerBinary),
      "-lm"
    ];
    if (process.platform !== "win32") args.push("-pthread");
    const compiled = run("gcc", args);
    if (compiled.status !== 0) {
      sanitizerResults[name] = {
        status: "unavailable",
        detail: (compiled.stderr || compiled.stdout || "compile failed").slice(0, 2000)
      };
      continue;
    }
    const executed = run(sanitizerBinary, []);
    const detail = (executed.stderr || executed.stdout || "").slice(0, 2000);
    const runtimeMissing = executed.status !== 0 && /shared librar|cannot open|dll/i.test(detail) &&
      !/AddressSanitizer|runtime error|LeakSanitizer/i.test(detail);
    sanitizerResults[name] = {
      status: executed.status === 0 ? "passed" : runtimeMissing ? "unavailable" : "failed",
      detail: executed.status === 0 ? null : detail
    };
    process.stdout.write(executed.stdout || "");
    process.stderr.write(executed.stderr || "");
    if (sanitizerResults[name].status === "failed") process.exit(6);
  }
}

let testRuns = 0;
let runtimeWaitFaultRuns = 0;
if (runTests) {
  compile(testBinary, [
    `${nativeRoot}/tests/test_habit_fit.c`,
    `${nativeRoot}/protocol.c`,
    ...numericSources
  ], ["-DSM_RUNTIME_TESTING"]);
  for (let iteration = 0; iteration < 2; iteration++) {
    const test = run(testBinary, []);
    process.stdout.write(test.stdout || "");
    process.stderr.write(test.stderr || "");
    if (test.status !== 0) process.exit(test.status ?? 5);
    testRuns++;
  }
  const fault = run(testBinary, ["--runtime-wait-failure"]);
  if (fault.status === 0 || fault.status === 98 || fault.status === 99) {
    process.stderr.write(`runtime wait failure returned unsafely: ${fault.status}\n`);
    process.exit(7);
  }
  runtimeWaitFaultRuns++;
}

const binarySha256 = createHash("sha256").update(readFileSync(binary)).digest("hex");
const relativeOutput = relative(repositoryRoot, binary);
const externalOutput = isAbsolute(relativeOutput) || relativeOutput.startsWith(`..${sep}`);
const manifest = {
  engineVersion,
  protocolVersion: 1,
  binary: basename(binary),
  binarySha256,
  compileArgs: compileArgs.map((arg, index) => compileArgs[index - 1] === "-o"
    ? externalOutput ? "<external-output>" : relativeOutput.split(sep).join("/")
    : arg),
  gcc: (toolchain.stdout || "").split(/\r?\n/)[0],
  platform: process.platform,
  arch: process.arch,
  testRuns,
  runtimeWaitFaultRuns,
  sanitizers: sanitizerResults
};
writeFileSync(`${binary}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(manifest)}\n`);
