import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve, relative, sep } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "../../..");
const webRoot = resolve(root, "apps/web");

function sourceFiles(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    const path = resolve(entry.parentPath, entry.name);
    return entry.isDirectory() ? [] : path.endsWith(".ts") || path.endsWith(".tsx") ? [path] : [];
  });
}

function moduleSpecifiers(path) {
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const modules = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      modules.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      if (argument && ts.isStringLiteral(argument)) modules.push(argument.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return modules;
}

test("public research contracts stay pure and the native port exists", () => {
  const port = resolve(webRoot, "src/server/native/native-compute-port.ts");
  assert.equal(existsSync(port), true, "NATIVE_PORT_MISSING");
});

test("research contracts and native engines have no application infrastructure dependencies", () => {
  for (const name of ["types.ts", "validate.ts", "index.ts"]) {
    const path = resolve(root, `packages/core/src/ai-native-research/${name}`);
    for (const specifier of moduleSpecifiers(path)) {
      assert.doesNotMatch(
        specifier,
        /@prisma|next\/|apps\/web|ai-gateway|model-fit-queue/,
        `${relative(root, path)} must not import ${specifier}`
      );
    }
  }
  for (const name of ["main.rs", "protocol.rs", "registry.rs", "result.rs"]) {
    const path = resolve(root, `packages/core/native-research/src/${name}`);
    assert.doesNotMatch(readFileSync(path, "utf8"), /std::net|reqwest|postgres|sqlx/);
  }
  const nativeRoot = resolve(root, "packages/core/native");
  const nativeSources = readdirSync(nativeRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && /\.(?:c|h)$/.test(entry.name))
    .map((entry) => resolve(entry.parentPath, entry.name));
  assert.ok(nativeSources.length >= 8, "split C17 source inventory must exist");
  for (const path of nativeSources) {
    assert.doesNotMatch(
      readFileSync(path, "utf8"),
      /libpq|curl|winsock|sys\/socket|std::net/,
      `${relative(root, path)} must not access application infrastructure`
    );
  }
});

test("HTTP routes depend on use cases rather than concrete native adapters", () => {
  const routes = sourceFiles(resolve(webRoot, "src/app/api")).filter((path) =>
    path.split(sep).includes("api") && path.endsWith(`${sep}route.ts`)
  );
  assert.ok(routes.length > 0, "API route inventory must not be empty");
  for (const path of routes) {
    for (const specifier of moduleSpecifiers(path)) {
      assert.doesNotMatch(
        specifier,
        /server\/native\/(?!native-compute-port)|native\/(?:c|rust)-.*adapter/,
        `${relative(root, path)} must not import concrete adapter ${specifier}`
      );
    }
  }
});

test("decision contract and Node-only runtime stay behind their module boundaries", () => {
  const contract = resolve(webRoot, "src/server/assistant-decision.ts");
  for (const specifier of moduleSpecifiers(contract)) {
    assert.doesNotMatch(specifier, /@prisma|generated\/prisma|next\/|ai-gateway|model-fit-queue|\/native\//);
  }
  for (const file of sourceFiles(resolve(webRoot, "src/app"))) {
    if (!/^\s*["']use client["']/u.test(readFileSync(file, "utf8"))) continue;
    for (const specifier of moduleSpecifiers(file)) {
      assert.doesNotMatch(specifier, /@stepmark\/core\/node\/|\/server\/native\/|\/server\/assistant-decision/);
    }
  }
});

test("domain assistant handlers delegate external AI and process execution to application ports", () => {
  const handlers = sourceFiles(resolve(webRoot, "src/server/research"))
    .filter((path) => path.endsWith("-assistant.ts") && !path.endsWith("shared-assistant.ts"));
  assert.ok(handlers.some((path) => path.endsWith("intervention-rule-assistant.ts")));
  for (const path of handlers) {
    for (const specifier of moduleSpecifiers(path)) {
      assert.doesNotMatch(specifier, /ai-gateway|assistant-provider|node:(?:child_process|net|http|https)|native\/(?!native-compute-port)/);
    }
    assert.doesNotMatch(readFileSync(path, "utf8"), /\b(?:fetch|spawn|execFile)\s*\(/u);
  }
});
