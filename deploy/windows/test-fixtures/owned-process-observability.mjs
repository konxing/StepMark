import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processRows(pids) {
  const ids = [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
  if (ids.length === 0) return [];
  const filter = ids.map((pid) => `ProcessId = ${pid}`).join(" OR ");
  const command = `@(Get-CimInstance Win32_Process -Filter '${filter}' -Property ProcessId,Name,ThreadCount,WorkingSetSize,CreationDate | Select-Object ProcessId,Name,ThreadCount,WorkingSetSize,@{n='Created';e={$_.CreationDate.ToFileTimeUtc().ToString()}}) | ConvertTo-Json -Compress`;
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8", timeout: 5000, windowsHide: true
  }).trim();
  if (!output) return [];
  const parsed = JSON.parse(output);
  return Array.isArray(parsed) ? parsed : [parsed];
}

export const ownedPids = (state) => Object.values(state).filter(Number.isSafeInteger);

export function identifyOwnedProcesses(state) {
  const identities = Object.fromEntries(processRows(ownedPids(state)).map(({ ProcessId, Created }) => [ProcessId, Created]));
  assert.equal(Object.keys(identities).length, new Set(ownedPids(state)).size, "owned tree missing before stop");
  return { ...state, identities };
}

function ownedRows(state) {
  return processRows(ownedPids(state)).filter(({ ProcessId, Created }) => state.identities[ProcessId] === Created);
}

function processTreeSnapshot() {
  const command = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Select-Object ProcessId,ParentProcessId,@{n='Created';e={$_.CreationDate.ToFileTimeUtc().ToString()}} | ConvertTo-Json -Compress";
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    // The Windows runner had a cold CIM start during the first snapshot.
    encoding: "utf8", timeout: 12_000, windowsHide: true
  }).trim();
  const parsed = output ? JSON.parse(output) : [];
  return Array.isArray(parsed) ? parsed : [parsed];
}

export function ownedTreeState(rootPid, snapshot = processTreeSnapshot) {
  assert.ok(Number.isSafeInteger(rootPid) && rootPid > 0);
  const rows = snapshot();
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
    const alive = ownedRows(state);
    if (alive.length === 0) return;
    if (Date.now() >= deadline) assert.fail(`owned processes survived: ${alive.map(({ ProcessId }) => ProcessId).join(",")}`);
    await delay(40);
  }
}

export function resourceSample(label, state) {
  const processes = (state ? ownedRows(state) : []).map((row) => ({
    pid: row.ProcessId, name: row.Name, threads: row.ThreadCount, workingSetBytes: Number(row.WorkingSetSize)
  }));
  return {
    label, processCount: processes.length,
    threadCount: processes.reduce((sum, row) => sum + row.threads, 0),
    workingSetBytes: processes.reduce((sum, row) => sum + row.workingSetBytes, 0),
    processes
  };
}
