import { resolve } from "node:path";
import nextEnvironment from "@next/env";
import { config as loadEnvironment } from "dotenv";
import { resolveRuntimePaths } from "../../packages/core/node/runtime-paths.mjs";

export function loadSiteEnvironment(paths) {
  process.env.NODE_ENV = "production";
  if (paths.layout) {
    const loaded = loadEnvironment({ path: paths.envFiles, quiet: true });
    if (loaded.error) throw new Error("读取安装配置失败。");
  } else {
    nextEnvironment.loadEnvConfig(resolve(paths.root, "apps/web"), false, {
      info() {},
      error() { throw new Error("读取网站环境配置失败。"); }
    });
  }
}

export function requiresPublicMode(environment) {
  return environment.STEPMARK_INGRESS_MODE === "windows-loopback" ||
    environment.APP_ORIGIN === "https://stepmark.xin";
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  try {
    loadSiteEnvironment(resolveRuntimePaths(import.meta.url));
    process.stdout.write(requiresPublicMode(process.env) ? "public\n" : "local\n");
  } catch {
    process.exitCode = 1;
  }
}
