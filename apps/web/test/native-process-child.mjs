import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const mode = process.argv[2];

function responseFor(request, engineVersion = "test-engine-v1") {
  return {
    ok: true,
    requestId: request.requestId,
    protocolVersion: 1,
    engineVersion,
    result: { echo: request.request.echo }
  };
}

async function runSession() {
  const retained = [];
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const request = JSON.parse(line);
    const action = request.request.action;
    if (action === "hang") {
      setInterval(() => {}, 1000);
      continue;
    }
    if (action === "memory") {
      setInterval(() => {
        retained.push(Buffer.alloc(16 * 1024 * 1024, 1));
      }, 25);
      continue;
    }
    if (action === "delay") {
      await new Promise((resolveWait) => setTimeout(resolveWait, request.request.delayMs));
    }
    if (action === "corrupt") {
      process.stdout.write("not-json\n");
      continue;
    }
    if (action === "oversize") {
      process.stdout.write(`${" ".repeat(8 * 1024 * 1024 + 2)}\n`);
      continue;
    }
    const response = responseFor(request);
    if (action === "wrong-id") response.requestId = `wrong:${request.requestId}`;
    process.stdout.write(`${JSON.stringify(response)}\n`);
    if (action === "multiple") process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

if (mode === "process-limit") {
  // Run before reading a request. The kernel must apply the Job at creation.
  for (let index = 0; index < 4; index++) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true, stdio: "ignore", windowsHide: true
    });
    child.on("error", () => {});
    child.unref();
  }
  setInterval(() => {}, 1000);
} else if (mode === "session") {
  await runSession();
} else {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;

  if (mode === "exit") process.exit(7);
  if (mode === "tree") {
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    writeFileSync(process.argv[3], JSON.stringify({ parent: process.pid, child: grandchild.pid }));
    setInterval(() => {}, 1000);
  } else if (mode === "hang") {
    if (process.argv[3]) writeFileSync(process.argv[3], "ready");
    setInterval(() => {}, 1000);
  } else if (mode === "memory") {
    const retained = [];
    setInterval(() => {
      retained.push(Buffer.alloc(16 * 1024 * 1024, 1));
    }, 25);
  } else if (mode === "corrupt") {
    process.stdout.write("not-json\n");
  } else if (mode === "nonfinite") {
    process.stdout.write("{\"ok\":true,\"requestId\":1,\"protocolVersion\":1,\"engineVersion\":\"test-engine-v1\",\"result\":{\"value\":1e999}}\n");
  } else if (mode === "invalid-utf8") {
    process.stdout.write(Buffer.from([0xff, 0x0a]));
  } else {
    const request = JSON.parse(input);
    const response = responseFor(
      request,
      mode === "wrong-version" ? "other-engine" : "test-engine-v1"
    );
    process.stdout.write(`${JSON.stringify(response)}${mode === "crlf" ? "\r\n" : "\n"}`);
    if (mode === "multiple") process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}
