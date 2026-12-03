import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync} from "node:fs";
import {rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";

async function waitUntil(check, label, timeoutMs = 15_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  assert.fail("Edge journey timed out waiting for " + label);
}

function edgeExecutable() {
  const candidates = [process.env["ProgramFiles(x86)"], process.env.ProgramFiles].filter(Boolean);
  return candidates.map((path) => join(path, "Microsoft", "Edge", "Application", "msedge.exe")).find(existsSync);
}

async function connect(url) {
  const socket = new WebSocket(url);
  const opened = Promise.withResolvers();
  socket.addEventListener("open", opened.resolve, { once: true });
  socket.addEventListener("error", () => opened.reject(new Error("Edge debugging socket failed")), { once: true });
  const openingTimeout = setTimeout(() => opened.reject(new Error("Edge debugging socket timed out")), 3000);
  try {
    await opened.promise;
  } catch (error) {
    socket.close();
    throw error;
  } finally {
    clearTimeout(openingTimeout);
  }
  let commandId = 0;
  const pending = new Map();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    const receive = pending.get(message.id);
    if (receive) receive(message);
  });
  return {
    socket,
    async call(method, params = {}) {
      const id = ++commandId;
      const command = Promise.withResolvers();
      const timeout = setTimeout(() => command.reject(new Error("Edge command timed out: " + method)), 4000);
      pending.set(id, ({ error, result }) => {
        if (error) command.reject(new Error("Edge rejected " + method));
        else command.resolve(result);
      });
      try {
        socket.send(JSON.stringify({ id, method, params }));
        return await command.promise;
      } finally {
        clearTimeout(timeout);
        pending.delete(id);
      }
    }
  };
}

const platformLabels = {
  chat: "允许向服务器配置的第三方",
  research: "允许 AI 在已认可目标和已有证据范围内选择后台研究"
};

export async function verifyWebAssistantInEdge({ origin, cookie, message, goalId, userId }) {
  const path = edgeExecutable();
  if (!path) return null;
  const profile = mkdtempSync(join(tmpdir(), "stepmark-edge-fixture-"));
  // All requests use loopback. Background external requests have no usable proxy.
  const child = spawn(path, [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-component-update", "--disable-sync", "--disable-background-mode", "--disable-extensions",
    "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=127.0.0.1;localhost",
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
    "--user-data-dir=" + profile, "about:blank"
  ], { windowsHide: true, stdio: "ignore" });
  const closed = new Promise((resolve) => {
    child.once("error", resolve);
    child.once("close", resolve);
  });
  let cdp;
  let browserSocket;
  let journeyFailed = false;
  try {
    const endpoint = await waitUntil(async () => {
      const portPath = join(profile, "DevToolsActivePort");
      if (!existsSync(portPath)) return null;
      const [portText, browserPath] = readFileSync(portPath, "utf8").split(/\r?\n/u);
      const port = Number(portText);
      if (!Number.isInteger(port) || port < 1 || port > 65535 ||
        !/^\/devtools\/browser\/[0-9a-f-]+$/u.test(browserPath ?? "")) return null;
      browserSocket = "ws://127.0.0.1:" + port + browserPath;
      try {
        const tabs = await fetch("http://127.0.0.1:" + port + "/json/list", { signal: AbortSignal.timeout(500) })
          .then((response) => response.json());
        const page = tabs.find((tab) => tab.type === "page");
        return /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/page\//u.test(page?.webSocketDebuggerUrl)
          ? page.webSocketDebuggerUrl : null;
      } catch { return null; }
    }, "a loopback debugging socket");
    cdp = await connect(endpoint);
    const evaluate = async (expression) => {
      const result = await cdp.call("Runtime.evaluate", { expression, returnByValue: true });
      assert.equal(result.exceptionDetails, undefined, "Edge evaluation failed");
      return result.result.value;
    };
    const equals = cookie.indexOf("=");
    assert.ok(equals > 0);
    const session = await cdp.call("Network.setCookie", {
      url: origin, name: cookie.slice(0, equals), value: cookie.slice(equals + 1), httpOnly: true
    });
    assert.ok(session.success);
    await cdp.call("Page.navigate", { url: origin + "/dashboard" });
    const checkbox = (label) => "Array.from(document.querySelectorAll('.assistant-consent')).find(e=>e.textContent.includes(" +
      JSON.stringify(label) + "))?.querySelector('input')";
    const enable = async (label) => {
      const input = checkbox(label);
      await waitUntil(() => evaluate("Boolean((" + input + ") && !(" + input + ").disabled)"), label);
      await evaluate("(" + input + ").click()");
      await waitUntil(() => evaluate("Boolean((" + input + ")?.checked && !(" + input + ").disabled)"), label + " saved");
    };
    await enable(platformLabels.chat);
    await enable(platformLabels.research);
    await evaluate("window.dispatchEvent(new CustomEvent('stepmark:discuss-goal',{detail:" +
      JSON.stringify({ id: goalId, text: message }) + "}))");
    const submit = "document.querySelector('.assistant-send-form button[type=submit]')";
    await waitUntil(() => evaluate("Boolean(" + submit + " && !" + submit + ".disabled)"), "send button");
    await evaluate(submit + ".click()");
    const resultVisible = () => evaluate("document.querySelector('[aria-label=\"本次研究任务\"]')?.textContent.includes('task_decomposition')");
    await waitUntil(resultVisible, "the real intervention result in the UI", 22_000);
    const requestId = await evaluate("sessionStorage.getItem(" +
      JSON.stringify("stepmark-assistant-research-request:" + userId) + ")");
    assert.match(requestId, /^[0-9a-f-]{36}$/u);
    // Reload replaces the document, then the same owner's receipt must reappear.
    await cdp.call("Page.reload");
    await waitUntil(() => evaluate("performance.getEntriesByType('navigation')[0]?.type==='reload'"), "page reload");
    await waitUntil(resultVisible, "the owner receipt after reload");
    return requestId;
  } catch (error) {
    journeyFailed = true;
    throw error;
  } finally {
    if (browserSocket) {
      let control;
      try {
        control = await connect(browserSocket);
        await control.call("Browser.close");
      } catch {}
      finally { control?.socket.close(); }
    }
    cdp?.socket.close();
    const exit = await Promise.race([closed.then(() => true), delay(5000, false, { ref: false })]);
    if (!exit) {
      child.kill();
      await closed;
    }
    try { await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); }
    catch (error) {
      if (!journeyFailed) throw error;
      console.error("Edge test profile cleanup failed for its temporary directory");
    }
  }
}
