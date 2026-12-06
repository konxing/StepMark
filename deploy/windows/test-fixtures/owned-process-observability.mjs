import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const runFile = promisify(execFile);
const powershellArgs = (command) => ["-NoProfile", "-NonInteractive", "-Command", command];
const processOptions = { encoding: "utf8", timeout: 5000, windowsHide: true };

function processRowsCommand(pids) {
  const ids = [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
  if (ids.length === 0) return null;
  const filter = ids.map((pid) => `ProcessId = ${pid}`).join(" OR ");
  return `@(Get-CimInstance Win32_Process -Filter '${filter}' -Property ProcessId,Name,ThreadCount,WorkingSetSize,CreationDate | Select-Object ProcessId,Name,ThreadCount,WorkingSetSize,@{n='Created';e={$_.CreationDate.ToFileTimeUtc().ToString()}}) | ConvertTo-Json -Compress`;
}

function parseRows(output) {
  const parsed = output.trim() ? JSON.parse(output) : [];
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function queryRows(command, options = processOptions) {
  if (!command) return [];
  const { stdout } = await runFile("powershell.exe", powershellArgs(command), options);
  return parseRows(stdout);
}

export const ownedPids = (state) => Object.values(state).filter(Number.isSafeInteger);

export function identifyOwnedProcesses(state) {
  // The root-only termination fixture publishes these identities before it intentionally blocks.
  const command = processRowsCommand(ownedPids(state));
  const rows = command ? parseRows(execFileSync("powershell.exe", powershellArgs(command), processOptions)) : [];
  const identities = Object.fromEntries(rows.map(({ ProcessId, Created }) => [ProcessId, Created]));
  assert.equal(Object.keys(identities).length, new Set(ownedPids(state)).size, "owned tree missing before stop");
  return { ...state, identities };
}

async function ownedRows(state) {
  const rows = await queryRows(processRowsCommand(ownedPids(state)));
  return rows.filter(({ ProcessId, Created }) => state.identities[ProcessId] === Created);
}

function processTreeSnapshot() {
  const command = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Select-Object ProcessId,ParentProcessId,@{n='Created';e={$_.CreationDate.ToFileTimeUtc().ToString()}} | ConvertTo-Json -Compress";
  // Preserve the cold-start allowance for the Runner's initial CIM query.
  return queryRows(command, { ...processOptions, timeout: 12_000 });
}

export async function ownedTreeState(rootPid, snapshot = processTreeSnapshot) {
  assert.ok(Number.isSafeInteger(rootPid) && rootPid > 0);
  const rows = await snapshot();
  const root = rows.find((row) => row.ProcessId === rootPid);
  assert.ok(root?.Created, "owned root missing from process snapshot");
  const owned = [root];
  const seen = new Set([rootPid]);
  for (const parent of owned) {
    for (const row of rows) {
      // Windows retains the original parent PID after exit. A reused PID
      // cannot own a process that was created before its current parent.
      if (row.ParentProcessId !== parent.ProcessId || seen.has(row.ProcessId) ||
        !row.Created || BigInt(row.Created) < BigInt(parent.Created)) continue;
      seen.add(row.ProcessId);
      owned.push(row);
    }
  }
  const state = Object.fromEntries(owned.map(({ ProcessId }, index) =>
    [index === 0 ? "rootPid" : `child${index}`, ProcessId]));
  const identities = Object.fromEntries(owned.map(({ ProcessId, Created }) => [ProcessId, Created]));
  return { ...state, identities };
}

export async function assertReaped(state) {
  const deadline = Date.now() + 6000;
  for (;;) {
    const alive = await ownedRows(state);
    if (alive.length === 0) return;
    if (Date.now() >= deadline) assert.fail(`owned processes survived: ${alive.map(({ ProcessId }) => ProcessId).join(",")}`);
    await delay(40);
  }
}

export async function resourceSample(label, state) {
  const processes = (state ? await ownedRows(state) : []).map((row) => ({
    pid: row.ProcessId, name: row.Name, threads: row.ThreadCount, workingSetBytes: Number(row.WorkingSetSize)
  }));
  return {
    label, processCount: processes.length,
    threadCount: processes.reduce((sum, row) => sum + row.threads, 0),
    workingSetBytes: processes.reduce((sum, row) => sum + row.workingSetBytes, 0),
    processes
  };
}
