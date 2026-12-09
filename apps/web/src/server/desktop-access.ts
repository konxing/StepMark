export const DESKTOP_TOKEN_PREFIX = "sm_desktop_";
export const DESKTOP_WORKSPACE_SCOPE = "workspace-v1";
export const DESKTOP_WORKSPACE_PREFIX = "sm_desktop_v2.";
export type DesktopScope = "read-only" | typeof DESKTOP_WORKSPACE_SCOPE;

const tokenSecret = /^[A-Za-z0-9_-]{43}$/u;
const uuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const habitDetail = new RegExp(`^/api/v1/habits/${uuid}/(?:progress|training)$`, "u");
const habitReflections = new RegExp(`^/api/v1/habits/${uuid}/reflections$`, "u");
const goalDetail = new RegExp(`^/api/v1/goals/${uuid}$`, "u");
const goalPlan = new RegExp(`^/api/v1/goals/${uuid}/plan$`, "u");
const desktopStatuses = new Set(["PENDING", "ACTIVE", "PAUSED", "COMPLETED", "ARCHIVED"]);

export function desktopTokenScope(token: string): DesktopScope | null {
  if (token.startsWith(DESKTOP_WORKSPACE_PREFIX)) {
    return tokenSecret.test(token.slice(DESKTOP_WORKSPACE_PREFIX.length)) ? DESKTOP_WORKSPACE_SCOPE : null;
  }
  return token.startsWith(DESKTOP_TOKEN_PREFIX) &&
    tokenSecret.test(token.slice(DESKTOP_TOKEN_PREFIX.length)) ? "read-only" : null;
}

export function desktopAccessAllowed(scope: DesktopScope, method: string, path: string): boolean {
  if (method === "GET" && (path === "/api/v1/me" || path === "/api/v1/habits" || habitDetail.test(path))) {
    return true;
  }
  if (scope !== DESKTOP_WORKSPACE_SCOPE) return false;
  if (path === "/api/v1/observations" || habitReflections.test(path)) return method === "GET";
  if (path === "/api/v1/measurement-evidence") return method === "GET";
  if (path === "/api/v1/assistant") return method === "GET" || method === "POST";
  if (path === "/api/v1/assistant/evidence") return method === "GET" || method === "PATCH";
  if (path === "/api/v1/quant/model-ai-consent") return method === "GET" || method === "PUT";
  if (path === "/api/v1/goals") return method === "GET";
  if (method === "PUT" && goalPlan.test(path)) return true;
  return goalDetail.test(path) && (method === "GET" || method === "PATCH");
}

export function desktopGoalStatusAllowed(input: { status?: string | undefined }): boolean {
  return typeof input.status === "string" && desktopStatuses.has(input.status) &&
    Object.keys(input).every((field) => field === "expectedRevision" || field === "status");
}
