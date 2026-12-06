import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

const fullRoot = process.env.STEPMARK_FULL_RELEASE_TEST_ROOT;
const windowsPackage = { skip: process.platform !== "win32" || !fullRoot ? "requires an assembled Windows artifact" : false };

function copyRelease(destination) {
  const result = spawnSync(join(process.env.SystemRoot, "System32", "robocopy.exe"), [resolve(fullRoot), destination,
    "/E", "/R:0", "/W:0", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"], { windowsHide: true, timeout: 120_000 });
  assert.ifError(result.error);
  assert.ok(result.status >= 0 && result.status < 8, `copy failed with code ${result.status}`);
  assert.ok(existsSync(join(destination, "stepmark-setup.json")), "copy did not contain the manifest");
}

function verifyInventory(root, manifest) {
  for (const [name, expected] of Object.entries(manifest.files)) {
    assert.equal(createHash("sha256").update(readFileSync(join(root, name))).digest("hex"), expected, name);
  }
}

function doctor(root) {
  // The low-load verifier can take longer on a freshly copied Windows package.
  const report = spawnSync(join(root, "StepMark-Setup.exe"), ["--doctor", root], {
    encoding: "utf8", timeout: 180_000, windowsHide: true
  });
  assert.ifError(report.error);
  assert.ok(report.stdout.trim(), `setup doctor emitted no JSON (exit ${report.status})`);
  const { checks } = JSON.parse(report.stdout);
  return { code: report.status, checks, package: checks.find(item => item.step === "package") };
}

function unlistedFiles(root, manifest) {
  const expected = new Set([...Object.keys(manifest.files), "stepmark-setup.json", "StepMark-Setup.exe",
    "SHA256SUMS.txt", "BUILD-NOTICE.txt"].map(path => path.toLowerCase()));
  const extra = [];
  const pending = [""];
  while (pending.length && extra.length < 20) {
    const parent = pending.pop();
    for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
      const path = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (path !== "config" && path !== "apps/web/.next/cache") pending.push(path);
      } else if (!expected.has(path.toLowerCase())) {
        extra.push(path);
        if (extra.length === 20) return extra;
      }
    }
  }
  return extra;
}

async function exerciseDesktopLogin(origin, account) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  let callback;
  const listener = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method !== "GET" || url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    callback = url.searchParams;
    response.writeHead(204).end();
  });
  await new Promise((ready, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", ready);
  });
  const request = (path, options = {}) => fetch(`${origin}${path}`, {
    ...options, redirect: "manual", signal: AbortSignal.timeout(12_000)
  });
  const post = (path, body, headers = {}) => request(path, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  try {
    const redirectUri = `http://127.0.0.1:${listener.address().port}/callback`;
    const query = new URLSearchParams({ code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      state, redirect_uri: redirectUri, scope: "workspace-v1" });
    const authorization = `/api/v1/auth/desktop/authorize?${query}`;
    const loggedOut = await request(authorization);
    assert.equal(loggedOut.status, 302, "desktop login must start through the local browser account page");
    const loginPage = new URL(loggedOut.headers.get("location"));
    assert.ok(loginPage.origin === origin && loginPage.pathname === "/login" &&
      loginPage.searchParams.get("next") === authorization, "the login page must preserve the requested desktop authorization");

    const login = await post("/api/v1/auth/login", account, { Origin: origin });
    assert.equal(login.status, 200, "the bundled account must sign in through the Web API");
    const cookie = login.headers.getSetCookie().find(value => value.startsWith("sm_session="))?.split(";", 1)[0];
    assert.ok(cookie, "the local login must issue a browser session");
    const browser = { Cookie: cookie };
    const browserProfile = await request("/api/v1/me", { headers: browser });
    assert.equal(browserProfile.status, 200);
    const { user: browserUser } = await browserProfile.json();
    assert.ok(browserUser.id && browserUser.email === account.email && browserUser.kind === "WEB", "the browser must identify the fixture account");
    const consent = await request(authorization, { headers: browser });
    assert.equal(consent.status, 200, "a verified account must receive the desktop consent page");
    const consentHtml = await consent.text();
    assert.ok(consentHtml.includes('name="approveScope" value="workspace-v1"') && consentHtml.includes(account.email),
      "the consent form must describe the workspace scope and current fixture account");
    const confirmed = await request(authorization, {
      method: "POST", headers: { ...browser, Origin: origin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ approveScope: "workspace-v1" })
    });
    assert.equal(confirmed.status, 303, "confirmed authorization must redirect to the local callback");
    const location = new URL(confirmed.headers.get("location"));
    assert.ok(`${location.origin}${location.pathname}` === redirectUri && !location.username && !location.password,
      "the browser must return only to the fixture callback");
    const received = await fetch(location, { redirect: "error", signal: AbortSignal.timeout(5000) });
    assert.equal(received.status, 204);
    assert.ok(callback?.get("state") === state && callback?.get("code"), "the callback must deliver the matching state and code");

    const grant = { code: callback.get("code"), codeVerifier: verifier, redirectUri };
    const exchange = await post("/api/v1/auth/desktop/exchange", grant);
    assert.equal(exchange.status, 200, "the paired service must exchange the desktop authorization for a session");
    const { accessToken, tokenType } = await exchange.json();
    assert.ok(tokenType === "Bearer" && typeof accessToken === "string" && /^sm_desktop_v2\.[A-Za-z0-9_-]{43}$/u.test(accessToken),
      "the desktop client must receive its workspace session type");
    const desktop = { headers: { Authorization: `Bearer ${accessToken}` } };
    const profile = await request("/api/v1/me", desktop);
    assert.equal(profile.status, 200);
    const { user } = await profile.json();
    assert.ok(user.id === browserUser.id && user.email === account.email && user.kind === "DESKTOP",
      "the desktop session must identify the same account as a desktop client");
    const habits = await request("/api/v1/habits", desktop);
    assert.equal(habits.status, 200);
    assert.ok(Array.isArray((await habits.json()).habits), "the desktop may read its own habits");
    assert.equal((await post("/api/v1/auth/desktop/exchange", grant)).status, 400, "the authorization is one-time");
    assert.equal((await request("/api/v1/auth/desktop/logout", { ...desktop, method: "POST" })).status, 200);
    assert.equal((await request("/api/v1/me", desktop)).status, 401, "the revoked session must no longer reach the account");
    assert.equal((await request("/api/v1/me", { headers: browser })).status, 200, "the account's browser session must stay active");
  } finally {
    await new Promise(closed => { listener.close(closed); listener.closeAllConnections(); });
  }
}

test("the installed setup accepts its own manifest and rejects a damaged file", {
  ...windowsPackage, timeout: 480_000
}, () => {
  const directory = mkdtempSync(join(tmpdir(), "StepMark 校验验收-"));
  const root = join(directory, "含空格 路径");
  try {
    copyRelease(root);
    assert.equal(doctor(root).package.ready, true);
    const lockPath = join(root, "package-lock.json");
    writeFileSync(lockPath, Buffer.concat([readFileSync(lockPath), Buffer.from("\n")]));
    const corrupted = doctor(root);
    assert.equal(corrupted.code, 1);
    assert.equal(corrupted.package.code, "RELEASE_INTEGRITY");
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("the complete Windows artifact runs migration, seed, Web + Worker, and local desktop authorization using bundled Node", {
  ...windowsPackage, timeout: 600_000
}, async context => {
  const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
  assert.ok(scratch && basename(scratch).startsWith("stepmark-v32-pg-"));
  assert.equal(process.env.DATABASE_URL, process.env.DIRECT_URL);
  const target = new URL(process.env.DATABASE_URL);
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/postgres");
  const db = new pg.Client({ connectionString: target.href, connectionTimeoutMillis: 3000 });
  const directory = mkdtempSync(join(tmpdir(), "StepMark 发布验收-"));
  const root = join(directory, "完整 部署");
  let site;
  let exited;
  try {
    await db.connect();
    const { rows: [identity] } = await db.query("SELECT current_setting('data_directory') AS directory, inet_server_port() AS port");
    assert.equal(realpathSync(identity.directory), realpathSync(join(scratch, "data")));
    assert.equal(identity.port, Number(target.port));
    copyRelease(root);
    assert.equal(existsSync(join(root, ".git")), false);
    assert.equal(existsSync(join(root, "config/.env")), false);
    const manifest = JSON.parse(readFileSync(join(root, "stepmark-setup.json"), "utf8"));
    verifyInventory(root, manifest);
    const origin = "http://127.0.0.1:8080";
    assert.equal(await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null), null,
      "the smoke must not use a pre-existing service");
    const node = join(root, "runtime/node/node.exe");
    const web = join(root, "apps/web");
    const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.SystemRoot + "\\System32",
      USERPROFILE: process.env.USERPROFILE, TEMP: directory, TMP: directory, STEPMARK_USE_SYSTEM_PROXY: "0",
      NEXT_TELEMETRY_DISABLED: "1", PRISMA_HIDE_UPDATE_MESSAGE: "1", JITI_FS_CACHE: "false" };
    const cli = (args, cwd, config = env, input) => execFileSync(node, args, {
      cwd, env: config, input, windowsHide: true, encoding: "utf8", timeout: 90_000
    });
    assert.equal(cli(["--version"], root).trim(), `v${manifest.nodeVersion}`);
    const migrationEnv = { ...env, DATABASE_URL: target.href, DIRECT_URL: target.href };
    const prisma = join(root, "node_modules/prisma/build/index.js");
    assert.match(cli([prisma, "migrate", "deploy"], web, migrationEnv), /have been successfully applied/u);
    cli(["--import", "tsx", "prisma/seed.ts"], web, migrationEnv);
    assert.match(cli([prisma, "migrate", "deploy"], web, migrationEnv), /No pending migrations/u);
    const { rows: [seeded] } = await db.query('SELECT count(*)::int AS tasks FROM "Task"');
    assert.equal(seeded.tasks, 16);
    const account = { email: "desktop-smoke@example.test", password: randomBytes(24).toString("base64url") };
    cli(["--import", "tsx", "scripts/create-local-account.ts", "--setup-stdin"], web, migrationEnv, JSON.stringify(account));

    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "config/.env"), [
      `DATABASE_URL=${target.href}`, `DIRECT_URL=${target.href}`, `RATE_LIMIT_SECRET=${process.env.RATE_LIMIT_SECRET}`,
      `AI_ASSISTANT_DIGEST_SECRET=${process.env.AI_ASSISTANT_DIGEST_SECRET}`
    ].join("\n") + "\n", { flag: "wx" });
    site = spawn(node, ["deploy/windows/start-site.mjs"], {
      cwd: root, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
    });
    site.stdin.on("error", () => {});
    let stdout = "";
    site.stdout.on("data", bytes => { stdout = (stdout + bytes.toString("utf8")).slice(-16384); });
    site.stderr.on("data", () => {});
    exited = new Promise((resolveExit, rejectExit) => { site.once("error", rejectExit); site.once("close", resolveExit); });
    const end = Date.now() + 75_000;
    let ready = false;
    while (Date.now() < end && site.exitCode === null) {
      if (/^STEPMARK_WORKER ready \d+$/mu.test(stdout)) {
        const reply = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
        if (reply?.ok && (await reply.json()).service === "stepmark-web") { ready = true; break; }
      }
      await delay(250);
    }
    assert.ok(ready, "the packaged launcher did not report both Web and Worker readiness");
    await exerciseDesktopLogin(origin, account);
    context.diagnostic("Verified desktop consent, loopback callback, one-time workspace session, and scoped logout.");
    site.stdin.end("stop\n");
    assert.equal(await Promise.race([exited, delay(15_000, "shutdown timeout", { ref: false })]), 0);
    verifyInventory(root, manifest);
    const second = doctor(root);
    if (second.code !== 0) {
      assert.fail(JSON.stringify({ check: "installed-package-second-launch", exitCode: second.code,
        checks: second.checks, extraFiles: unlistedFiles(root, manifest) }));
    }
  } finally {
    if (site?.exitCode === null && site.signalCode === null) {
      site.kill();
      await Promise.race([exited.catch(() => {}), delay(5000, null, { ref: false })]);
    }
    await db.end();
    rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});
