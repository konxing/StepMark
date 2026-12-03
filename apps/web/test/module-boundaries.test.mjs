import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, resolve, relative } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "../../..");
const webRoot = resolve(root, "apps/web");
const normalize = (path) => path.replaceAll("\\", "/");
const webServer = "apps/web/src/server/";
const codeFile = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const casing = ts.sys.useCaseSensitiveFileNames ? (name) => name : (name) => name.toLowerCase();

function sourceFiles(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    if (!entry.isFile()) return [];
    const file = normalize(relative(root, resolve(entry.parentPath, entry.name)));
    return codeFile.test(file) && !file.endsWith(".d.ts") && !file.includes("/generated/") ? [file] : [];
  }).sort();
}

function projectOptions(directory) {
  const path = resolve(root, directory, "tsconfig.json");
  const config = ts.readConfigFile(path, ts.sys.readFile);
  assert.equal(config.error, undefined);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, resolve(root, directory));
  return { options, cache: ts.createModuleResolutionCache(resolve(root, directory), casing, options) };
}

function readSource(path) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const dependencies = [];
  const add = (specifier, typeOnly) => {
    if (specifier && ts.isStringLiteralLike(specifier)) dependencies.push({ specifier: specifier.text, typeOnly });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, node.importClause?.isTypeOnly === true);
    else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, node.isTypeOnly);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, true);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly);
    } else if (ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      add(node.arguments[0], false);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  let client = false;
  for (const statement of source.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (statement.expression.text === "use client") client = true;
  }
  return { client, dependencies };
}

function moduleGraph() {
  const projects = ["apps/web", "packages/core", "packages/contracts"];
  const options = new Map(projects.map((project) => [project, projectOptions(project)]));
  const files = [
    ...projects.flatMap((project) => sourceFiles(resolve(root, project, "src"))),
    ...sourceFiles(resolve(root, "packages/core/node")),
    "apps/web/scripts/run-model-fit-jobs.ts"
  ].sort();
  const known = new Set(files);
  const graph = new Map();
  for (const file of files) {
    const project = projects.find((directory) => file.startsWith(directory + "/"));
    const { options: compilerOptions, cache } = options.get(project);
    const path = resolve(root, file);
    const { client, dependencies } = readSource(path);
    const edges = dependencies.map((edge) => {
      const resolution = ts.resolveModuleName(edge.specifier, path, compilerOptions, ts.sys, cache).resolvedModule;
      const stylesheet = /^\.{1,2}\/.*\.css$/u.test(edge.specifier) ? resolve(dirname(path), edge.specifier) : null;
      const target = resolution?.resolvedFileName ?? (stylesheet && existsSync(stylesheet) ? stylesheet : null);
      const resolved = target ? normalize(relative(root, target)) : null;
      return { ...edge, resolved, to: known.has(resolved) ? resolved : null };
    });
    graph.set(file, { client, edges });
  }
  return graph;
}

const graph = moduleGraph();
const imports = [...graph].flatMap(([from, { edges }]) => edges.map((edge) => ({ from, ...edge })));

function cycleInGraph() {
  const active = new Set();
  const visited = new Set();
  const path = [];
  function visit(module) {
    if (active.has(module)) return [...path.slice(path.indexOf(module)), module];
    if (visited.has(module)) return null;
    visited.add(module);
    active.add(module);
    path.push(module);
    for (const { to } of graph.get(module).edges) {
      if (to) {
        const cycle = visit(to);
        if (cycle) return cycle;
      }
    }
    path.pop();
    active.delete(module);
    return null;
  }
  for (const module of graph.keys()) {
    const cycle = visit(module);
    if (cycle) return cycle;
  }
  return null;
}

function serverDependency(edge) {
  return edge.resolved?.startsWith(webServer) ||
    edge.resolved?.startsWith("apps/web/src/generated/") ||
    edge.resolved?.startsWith("packages/core/node/") ||
    edge.specifier === "server-only" || isBuiltin(edge.specifier) ||
    /^(?:pg|@prisma\/[^/]+)(?:\/|$)/u.test(edge.specifier);
}

function clientServerPath(client) {
  const visited = new Set([client]);
  const queue = [[client]];
  for (let index = 0; index < queue.length; index++) {
    const path = queue[index];
    for (const edge of graph.get(path.at(-1)).edges) {
      if (edge.typeOnly) continue;
      if (serverDependency(edge)) return [...path, edge.resolved ?? edge.specifier];
      if (edge.to && !visited.has(edge.to)) {
        visited.add(edge.to);
        queue.push([...path, edge.to]);
      }
    }
  }
  return null;
}

test("the resolved dependency graph is acyclic and exposes the public workspace entry points", (t) => {
  const workspaceExports = new Map(["core", "contracts"].map((name) => {
    const pkg = JSON.parse(readFileSync(resolve(root, "packages", name, "package.json"), "utf8"));
    return [name, new Set(Object.keys(pkg.exports).map((key) => pkg.name + (key === "." ? "" : key.slice(1))))];
  }));
  const unresolved = imports.filter(({ specifier, resolved }) =>
    !resolved && /^(?:\.{1,2}\/|@\/|@stepmark\/)/u.test(specifier));
  assert.deepEqual(unresolved, [], "Unresolved workspace imports");
  assert.equal(cycleInGraph()?.join(" -> "), undefined, "Workspace dependency cycle");
  const bypassed = imports.filter(({ from, to, specifier }) => {
    const match = to?.match(/^packages\/(core|contracts)\//u);
    return match && !from.startsWith("packages/" + match[1] + "/") && !workspaceExports.get(match[1]).has(specifier);
  });
  assert.deepEqual(bypassed, [], "Workspace imports must use declared public exports");

  const fanIn = new Map([...graph.keys()].map((module) => [module, 0]));
  const fanOut = new Map();
  for (const [module, { edges }] of graph) {
    const runtime = new Set(edges.filter((edge) => edge.to && !edge.typeOnly).map((edge) => edge.to));
    fanOut.set(module, runtime.size);
    for (const target of runtime) fanIn.set(target, fanIn.get(target) + 1);
  }
  const ranked = (map) => [...map].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const metrics = {
    modules: graph.size,
    internalEdges: imports.filter(({ to }) => to).length,
    runtimeEdges: [...fanOut.values()].reduce((total, count) => total + count, 0),
    topFanIn: ranked(fanIn),
    topFanOut: ranked(fanOut)
  };
  t.diagnostic(JSON.stringify(metrics));
  const output = process.env.STEPMARK_MODULE_GRAPH_OUTPUT;
  if (output) writeFileSync(output, JSON.stringify({ metrics, modules: Object.fromEntries(graph) }, null, 2) + "\n");
});

test("core and contract sources are independent of application infrastructure", () => {
  assert.ok(existsSync(resolve(webRoot, "src/server/native/native-compute-port.ts")), "NATIVE_PORT_MISSING");
  const forbidden = imports.filter(({ from, resolved, specifier }) =>
    from.startsWith("packages/") &&
    (resolved?.startsWith("apps/web/") || /^(?:next(?:\/|$)|@prisma\/|pg$)/u.test(specifier) ||
      (from.startsWith("packages/core/src/") && /^(?:node:)?(?:child_process|fs|http|https|net)(?:\/|$)/u.test(specifier))));
  assert.deepEqual(forbidden, [], "Core calculation and protocol modules must be pure");
  for (const name of ["main.rs", "protocol.rs", "registry.rs", "result.rs"]) {
    const file = resolve(root, "packages/core/native-research/src", name);
    assert.doesNotMatch(readFileSync(file, "utf8"), /std::net|reqwest|postgres|sqlx/);
  }
  const nativeRoot = resolve(root, "packages/core/native");
  const nativeSources = readdirSync(nativeRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && /\.(?:c|h)$/.test(entry.name))
    .map((entry) => resolve(entry.parentPath, entry.name));
  assert.ok(nativeSources.length >= 8, "Split C17 source inventory must exist");
  for (const file of nativeSources) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /libpq|curl|winsock|sys\/socket|std::net/, relative(root, file));
  }
});

test("HTTP routes use application APIs and the native port", () => {
  assert.ok([...graph.keys()].some((file) => file.startsWith("apps/web/src/app/api/") && file.endsWith("/route.ts")));
  const forbidden = imports.filter(({ from, resolved, specifier }) =>
    from.startsWith("apps/web/src/app/api/") && from.endsWith("/route.ts") &&
    ((resolved?.startsWith(webServer + "native/") && !resolved.endsWith("/native-compute-port.ts")) ||
      resolved?.startsWith("packages/core/node/") || specifier === "node:child_process" ||
      resolved === webServer + "model-fit-queue.ts" || resolved === webServer + "model-fit/scheduler.ts"));
  assert.deepEqual(forbidden, [], "Routes cannot load native implementations or the Worker composition");
});

test("browser modules never reach server implementations at runtime", () => {
  const paths = [...graph].flatMap(([file, module]) => {
    if (!module.client) return [];
    const path = clientServerPath(file);
    return path ? [path.join(" -> ")] : [];
  });
  assert.deepEqual(paths, [], "Client-to-server import paths");
});

const researchDomains = [
  "ability-context", "ability-measurement", "dual-habit", "evidence-utility", "habit-ability",
  "hierarchical-habit", "intervention-rule", "learning-dual", "prediction-fusion"
];
const researchDomain = (file) => researchDomains.find((domain) => file?.startsWith(webServer + "research/" + domain + "-"));

test("queue infrastructure and research domains stay behind their interfaces", () => {
  const genericQueue = /\/model-fit\/(?:contracts|attempt|job-store|scheduler)\.ts$/u;
  const coupled = imports.filter(({ from, resolved }) => {
    if (!resolved) return false;
    if (genericQueue.test(from)) {
      return resolved.startsWith(webServer) && !genericQueue.test(resolved);
    }
    const source = researchDomain(from);
    const target = researchDomain(resolved);
    return source && target && source !== target && /-(?:repository|worker|result|input)\.ts$/u.test(resolved);
  });
  assert.deepEqual(coupled, [], "Cross-domain internal dependency or model-specific scheduler import");
  for (const edge of graph.get(webServer + "assistant-decision.ts").edges) {
    assert.doesNotMatch(edge.specifier, /@prisma|generated\/prisma|next\/|ai-gateway|model-fit-queue|\/native\//u);
  }
  const handlers = [...graph.keys()].filter((file) => file.startsWith(webServer + "research/") &&
    file.endsWith("-assistant.ts") && !file.endsWith("shared-assistant.ts"));
  assert.ok(handlers.some((file) => file.endsWith("intervention-rule-assistant.ts")));
  for (const file of handlers) {
    for (const edge of graph.get(file).edges) {
      assert.doesNotMatch(edge.specifier, /ai-gateway|assistant-provider|node:(?:child_process|net|http|https)|native\/(?!native-compute-port)/u);
    }
    assert.doesNotMatch(readFileSync(resolve(root, file), "utf8"), /\b(?:fetch|spawn|execFile)\s*\(/u);
  }
});
