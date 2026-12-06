import { channel } from "node:diagnostics_channel";
import { get } from "node:http";

export async function probeLoopbackHealth(origin, signal) {
  const url = new URL("/api/health", origin);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password)
    throw new Error("HEALTH_PROBE_NOT_LOOPBACK");

  const response = await new Promise((resolve, reject) => {
    get(url, { agent: false, headers: { connection: "close" }, signal }, resolve).once("error", reject);
  });
  const { localPort, remoteAddress, remotePort } = response.socket;
  let body = "";
  response.setEncoding("utf8");
  for await (const chunk of response) body += chunk;
  if (remoteAddress !== "127.0.0.1" || remotePort !== Number(url.port || 80))
    throw new Error("HEALTH_PROBE_WRONG_PEER");
  return response.statusCode === 200 && JSON.parse(body).service === "stepmark-web" ? { localPort } : null;
}

function logHttp(event) {
  console.log("STEPMARK_SMOKE_HTTP " + JSON.stringify(event));
}

export function observeLoopbackServer(port) {
  const servers = new WeakSet(), sockets = new WeakSet();
  const routes = new Map([["/api/health", "health"], ["/login", "login"], ["/dashboard", "dashboard"]]);
  channel("http.server.request.start").subscribe(({ request, response, server }) => {
    const socket = request.socket;
    if (socket.localAddress !== "127.0.0.1" || socket.localPort !== port) return;
    const route = routes.get(request.url);
    if (!route) return;
    if (!servers.has(server)) {
      servers.add(server);
      logHttp({ event: "settings", keepAliveTimeout: server.keepAliveTimeout,
        keepAliveTimeoutBuffer: server.keepAliveTimeoutBuffer, headersTimeout: server.headersTimeout,
        requestTimeout: server.requestTimeout });
    }
    const peerPort = socket.remotePort;
    if (!sockets.has(socket)) {
      sockets.add(socket);
      socket.once("close", (hadError) => logHttp({ event: "close", peerPort, hadError }));
      socket.once("error", (error) => logHttp({ event: "error", peerPort,
        code: typeof error?.code === "string" && /^[A-Z0-9_]{1,50}$/u.test(error.code) ? error.code : "UNKNOWN" }));
    }
    const started = performance.now();
    logHttp({ event: "request", route, peerPort });
    response.once("finish", () => logHttp({ event: "response", route, peerPort,
      status: response.statusCode, elapsedMs: Math.round(performance.now() - started) }));
  });
}
