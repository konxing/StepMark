import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processRows(pids) {
  const ids = [...new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0))];
  if (ids.length === 0) return [];
  const command = `$ids = @(${ids.join(",")}); @(Get-CimInstance Win32_Process | Where-Object { $ids -contains $_.ProcessId } | Select-Object ProcessId,Name,ThreadCount,WorkingSetSize,@{n='Created';e={$_.CreationDate.ToFileTimeUtc().ToString()}}) | ConvertTo-Json -Compress`;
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

export function ownedTreeState(rootPid) {
  assert.ok(Number.isSafeInteger(rootPid) && rootPid > 0);
  const command = `$rows = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId); $ids = @(${rootPid}); for ($i = 0; $i -lt $ids.Count; $i++) { $parent = $ids[$i]; $ids += @($rows | Where-Object { $_.ParentProcessId -eq $parent } | Select-Object -ExpandProperty ProcessId) }; @($ids | Select-Object -Unique) | ConvertTo-Json -Compress`;
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8", timeout: 5000, windowsHide: true
  }).trim();
  const parsed = output ? JSON.parse(output) : [];
  const ids = Array.isArray(parsed) ? parsed : [parsed];
  return identifyOwnedProcesses(Object.fromEntries(ids.map((pid, index) => [index === 0 ? "rootPid" : `child${index}`, Number(pid)])));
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
