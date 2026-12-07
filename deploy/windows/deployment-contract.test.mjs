import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {requiresPublicMode} from "./site-configuration.mjs";

const directory=import.meta.dirname;
const read=name=>readFileSync(join(directory,name),"utf8");

test("the production launcher owns the existing loop Worker before starting Web",()=>{
  const source=read("start-site.mjs");
  assert.match(source,/runOwnedService/u);
  assert.match(source,/scripts\\?\/run-model-fit-jobs\.ts/u);
  assert.match(source,/"--loop"/u);
  assert.match(source,/"--retention"/u);
  assert.match(source,/resolveRuntimePaths\(import\.meta\.url\)/u);
  assert.match(read("site-configuration.mjs"),/paths\.envFiles/u);
  assert.doesNotMatch(source,/--env-file=\.env\.local/u);
  assert.ok(source.indexOf("startWorker")<source.indexOf("startWeb"));
  assert.doesNotMatch(source,/setInterval\([^\n]*startWorker/u);
});

test("standalone manager confirms configured public mode and the launcher still requires it",()=>{
  assert.equal(requiresPublicMode({APP_ORIGIN:"http://127.0.0.1:8080",STEPMARK_INGRESS_MODE:"windows-local"}),false);
  assert.equal(requiresPublicMode({APP_ORIGIN:"https://stepmark.xin"}),true);
  assert.equal(requiresPublicMode({STEPMARK_INGRESS_MODE:"windows-loopback"}),true);
  const manager=read("ServerManager.cs"),launcher=read("start-site.mjs");
  assert.match(manager,/await ReadSiteMode\(node\)/u);
  assert.match(manager,/if \(!publicMode\.HasValue\) return false/u);
  assert.match(manager,/publicMode\.Value \? " --public" : ""/u);
  assert.match(manager,/if \(mode\.HasValue && await StopSite\(\)\) await StartSite\(mode\)/u);
  assert.match(launcher,/if\(localOnly&&requiresPublicMode\(process.env\)\)/u);
});

test("the manager has one owned service action, Worker status, adjacent host pin and close-time cleanup",()=>{
  const source=read("ServerManager.cs");
  assert.match(source,/OwnedServiceProcess/u);
  assert.match(source,/workerStatus/u);
  assert.match(source,/STEPMARK_NATIVE_RESOURCE_HOST_SHA256/u);
  assert.match(source,/StepMark-Native-Resource-Host\.exe\.sha256/u);
  assert.match(source,/StopSynchronously/u);
  const build=read("build-manager.ps1");
  assert.match(build,/OwnedServiceProcess\.cs/u);
});

test("owned service cleanup never waits without a bound",()=>{
  assert.doesNotMatch(read("OwnedServiceProcess.cs"),/\.WaitForExit\(\s*\)/u);
});
