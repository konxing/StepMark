import { isIP } from "node:net";
import { aiProviderCatalog } from "@stepmark/contracts";

const completionSuffix = "/chat/completions";
const completionPath = /^\/(?:[A-Za-z0-9_-]+\/)*chat\/completions$/;
const restrictedHosts = new Set(aiProviderCatalog.restrictedHosts);
export const namedAiEndpoints: ReadonlyMap<string, string> = new Map(aiProviderCatalog.presets
  .filter(preset => preset.endpoint && preset.provider !== "compatible")
  .map(({ provider, endpoint }) => [provider, endpoint]));

function presetPath(host: string): string | undefined {
  for (const endpoint of namedAiEndpoints.values()) {
    const candidate = new URL(endpoint);
    if (candidate.hostname === host) return candidate.pathname;
  }
  const route = aiProviderCatalog.officialRoutes.find(candidate => candidate.hosts.includes(host));
  return route ? route.basePath + completionSuffix : undefined;
}

export function normalizeAiEndpoint(input: string): URL {
  const raw = input.trim();
  const invalid = () => new Error("AI_ENDPOINT_INVALID");
  if (!raw || raw.length > 512 || /[\s\u0000-\u0020\u007f\\%?#@]/u.test(raw)) throw invalid();
  const parts = /^https:\/\/([^/]+)(\/.*)?$/iu.exec(raw);
  if (!parts) throw invalid();
  const rawPath = parts[2] ?? "/";
  // Examine the original path before WHATWG URL parsing can erase dot segments.
  if (!/^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*$/u.test(rawPath)) throw invalid();
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid(); }
  const host = url.hostname;
  if (url.protocol !== "https:" || url.port || isIP(host) || host.length > 253 ||
      !/^([a-z0-9-]+\.)+[a-z0-9-]+$/u.test(host) ||
      /\.(?:localhost|local|internal|test)$/u.test(host)) throw invalid();
  const path = rawPath.replace(/\/$/u, "");
  if (/(?:^|\/)anthropic(?:\/|$)/iu.test(path)) throw invalid();
  let completion: string | undefined;
  if (!path) completion = presetPath(host);
  else if (completionPath.test(path)) completion = path;
  else if (/\/v[1-9][0-9]*$/u.test(path)) completion = path + completionSuffix;
  if (!completion || completion.length > 198 ||
      /\/chat\/completions(?:\/|$)/u.test(completion.slice(0, -completionSuffix.length))) throw invalid();
  url.pathname = completion;
  if (url.href.length > 512) throw invalid();
  return url;
}

/** Match operator authorization to the normalized origin, then enforce the known endpoint policy. */
export function requireAiEndpointPolicy(url: URL, allowedHost: string): void {
  if (url.hostname !== allowedHost.trim().toLowerCase()) throw new Error("AI_ENDPOINT_HOST_MISMATCH");
  if (restrictedHosts.has(url.hostname)) throw new Error("AI_ENDPOINT_PLAN_RESTRICTED");
}
