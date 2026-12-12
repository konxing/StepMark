import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, writeFileSync} from "node:fs";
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
  research: "允许 AI 选择后台研究。"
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
    const portPath = join(profile, "DevToolsActivePort");
    const endpoint = await waitUntil(async () => {
      let portFile;
      try {
        portFile = readFileSync(portPath, "utf8");
      } catch (error) {
        // Edge can hold an exclusive handle while writing its startup marker.
        if (error?.code === "ENOENT" || error?.code === "EBUSY") return null;
        throw error;
      }
      const [portText, browserPath] = portFile.split(/\r?\n/u);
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
    const metrics = (width, height, mobile = false) => cdp.call("Emulation.setDeviceMetricsOverride", {
      width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: 1, mobile
    });
    const capture = async (name) => {
      const folder = process.env.STEPMARK_UI_EVIDENCE_DIR;
      if (folder) {
        const screenshot = await cdp.call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
        writeFileSync(join(folder, name), Buffer.from(screenshot.data, "base64"));
      }
    };
    await metrics(1360, 920);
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
    await waitUntil(() => evaluate("Boolean(document.querySelector('.assistant-empty h2') && document.querySelector('.assistant-dictation'))"), "authorized workbench");
    await capture("web-workbench.png");

    // This checks the composer against the SpeechRecognition event contract without a microphone.
    assert.equal(await evaluate("window.isSecureContext"), true, "loopback Web must support a secure context");
    await evaluate(`Object.defineProperty(window, "SpeechRecognition", { configurable: true, value: class {
      start() {
        window.fixtureDictation = this;
        this.onstart?.();
      }
      stop() {
        this.onresult?.({ results: [{0:{transcript:"我先确认文件编码"},isFinal:true},{0:{transcript:"再核对读取方式。"},isFinal:true}] });
        this.onend?.();
      }
      abort() { this.onend?.(); }
    }}); true`);
    await waitUntil(() => evaluate("document.querySelector('.assistant-dictation')?.disabled === false"), "speech button enabled");
    await evaluate("document.querySelector('.assistant-send-form').scrollIntoView({block:'center',behavior:'instant'}); " +
      "document.querySelector('.assistant-dictation').click()");
    await waitUntil(() => evaluate("window.fixtureDictation?.interimResults && window.fixtureDictation?.continuous"),
      "live dictation opened (" + await evaluate("document.querySelector('#assistant-dictation-help')?.textContent") + ")");
    const visibleDraft = "document.querySelector('#assistant-message').value";
    await evaluate("window.fixtureDictation.onresult({results:[{0:{transcript:'我先确认'},isFinal:false}]})");
    await waitUntil(() => evaluate(visibleDraft + " === '我先确认'"), "interim speech before stopping");
    assert.equal(await evaluate("document.querySelector('.assistant-submit').disabled"), true);
    await evaluate("window.fixtureDictation.onresult({results:[{0:{transcript:'我先确认文件编码'},isFinal:true},{0:{transcript:'再核对'},isFinal:false}]})");
    await waitUntil(() => evaluate(visibleDraft + " === '我先确认文件编码 再核对'"), "a second speech segment");
    await capture("web-dictation.png");
    await evaluate("document.querySelector('.assistant-dictation').click()");
    const speechDraft = "我先确认文件编码 再核对读取方式。";
    await waitUntil(() => evaluate(visibleDraft + " === " + JSON.stringify(speechDraft)), "final speech draft");
    assert.equal(await evaluate("document.querySelector('#assistant-message').readOnly"), false);
    assert.equal(await evaluate("document.querySelectorAll('.assistant-message-user').length"), 0);

    await evaluate("document.querySelector('a[href=\"#goals\"]').click()");
    await waitUntil(() => evaluate("document.querySelector('.workbench-toolbar h1')?.textContent === '目标计划'"), "goals view");
    await evaluate("document.querySelector('nav[aria-label=\"工作台导航\"] a[href=\"#workbench\"]').click()");
    await waitUntil(() => evaluate("!document.querySelector('#assistant-records').hidden"), "return to chat");
    assert.equal(await evaluate(visibleDraft), speechDraft);

    await metrics(390, 844, true);
    await evaluate("window.scrollTo({top:0,behavior:'instant'})");
    await waitUntil(() => evaluate("innerWidth === 390 && document.documentElement.scrollWidth <= innerWidth"), "mobile layout without overflow");
    await capture("web-mobile.png");
    await metrics(1360, 920);

    await evaluate("document.querySelector('.assistant-permissions > summary').click()");
    await enable(platformLabels.research);
    await evaluate("document.querySelector('.assistant-permissions > summary').click()");
    const discussGoal = () => evaluate("window.dispatchEvent(new CustomEvent('stepmark:discuss-goal',{detail:" +
      JSON.stringify({ id: goalId, text: message }) + "}))");
    const submit = "document.querySelector('.assistant-send-form button[type=submit]')";
    const goalSelected = "Boolean(document.querySelector('.assistant-feedback-context button')?.textContent.includes('取消关联目标'))";
    // The send button is already enabled for the unsent dictation. Selecting
    // a goal must neither replace that text nor attach it to the goal.
    await discussGoal();
    await waitUntil(() => evaluate("document.querySelector('.assistant-notice')?.textContent.includes('已保留原草稿')"),
      "draft protection before goal discussion");
    assert.equal(await evaluate(visibleDraft), speechDraft);
    assert.equal(await evaluate(goalSelected), false);
    assert.equal(await evaluate("document.querySelectorAll('.assistant-message-user').length"), 0);

    // Explicitly clear the controlled textarea as a user edit before retrying.
    await evaluate(`(() => {
      const input = document.querySelector('#assistant-message');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await waitUntil(() => evaluate(visibleDraft + " === '' && " + submit + ".disabled"), "empty composer");
    await discussGoal();
    await waitUntil(() => evaluate(visibleDraft + " === " + JSON.stringify(message) + " && " + goalSelected +
      " && !" + submit + ".disabled"), "selected goal and research message");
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
    // Keep controlled CI failures actionable without logging cookies, input,
    // account IDs or private provider payloads.
    try {
      const snapshot = await cdp?.call("Runtime.evaluate", { returnByValue: true, expression: `({
        notice: Array.from(document.querySelectorAll('.assistant-notice')).map(e=>e.textContent).join(' ').slice(0,1400),
        research: document.querySelector('[aria-label="本次研究任务"]')?.textContent.slice(0,1000) ?? null,
        pointer: sessionStorage.getItem(${JSON.stringify("stepmark-assistant-research-request:" + userId)})
      })` });
      const ui = snapshot?.result?.value ?? null;
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
      if (ui && !uuid.test(ui.pointer ?? "")) ui.pointer = null;
      const deadline = Date.now() + 5000;
      const readOwn = async (path) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return null;
        const response = await fetch(origin + path, { headers: { cookie },
          signal: AbortSignal.timeout(Math.min(2000, remaining)) }).catch(() => null);
        return response?.ok ? response.json().catch(() => null) : null;
      };
      const history = await readOwn("/api/v1/assistant?view=history");
      const pendingAnalysisIds = (history?.pendingAnalysisIds ?? []).filter(id => uuid.test(id)).slice(-4);
      const latest = history?.messages?.filter(item => item.role === "user").at(-1)?.id.split(":")[0];
      const ids = [...new Set([...pendingAnalysisIds, ui?.pointer, latest].filter(id => uuid.test(id ?? "")))];
      const receipts = [];
      for (let index = 0; index < ids.length && index < 4; index++) {
        const result = await readOwn("/api/v1/assistant?requestId=" + encodeURIComponent(ids[index]));
        const analysisId = result?.receipt?.analysisRequestId;
        if (uuid.test(analysisId ?? "") && !ids.includes(analysisId)) ids.push(analysisId);
        const decision = result?.receipt?.decision ?? result?.decision;
        receipts.push({ id: ids[index], receiptState: result?.receiptState ?? "unavailable",
          analysisState: result?.analysisState, errorCode: result?.errorCode,
          outcomes: decision?.outcomes?.slice(0,4).map(({ kind, status, jobStatus, errorCode }) =>
            ({ kind, status, jobStatus, errorCode })) });
      }
      const diagnostic = JSON.stringify({ ui, pendingAnalysisIds, receipts });
      console.error("STEPMARK_EDGE_FAILURE " + (diagnostic.length <= 4000 ? diagnostic
        : JSON.stringify({ truncated: true, detail: diagnostic.slice(0,1800) })));
    } catch { console.error("STEPMARK_EDGE_FAILURE unavailable"); }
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
