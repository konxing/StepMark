import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync,spawn} from "node:child_process";
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {assertReaped,ownedPids,ownedTreeState,resourceSample} from "./test-fixtures/owned-process-observability.mjs";

test("ownership snapshots exclude children of a previous holder of a reused PID", async () => {
  const state = await ownedTreeState(80, () => [
    { ProcessId: 80, ParentProcessId: 10, Created: "200" },
    { ProcessId: 81, ParentProcessId: 80, Created: "100" },
    { ProcessId: 82, ParentProcessId: 81, Created: "300" },
    { ProcessId: 83, ParentProcessId: 80, Created: "201" },
    { ProcessId: 84, ParentProcessId: 83, Created: "202" },
    { ProcessId: 85, ParentProcessId: 83, Created: "199" }
  ]);
  assert.deepEqual(ownedPids(state), [80, 83, 84]);
  assert.deepEqual(state.identities, { 80: "200", 83: "201", 84: "202" });
});

const windowsDirectory=import.meta.dirname;
const repositoryRoot=resolve(windowsDirectory,"../..");
const serviceRoot=join(windowsDirectory,"test-fixtures","service-root.mjs");
const hostPath=join(repositoryRoot,"node_modules",".cache","stepmark-server-manager","StepMark-Native-Resource-Host.exe");
const windowsOnly={skip:process.platform!=="win32"?"requires Windows Job Objects":false};

const delay=ms=>new Promise(resolveWait=>setTimeout(resolveWait,ms));

test("cleanup never kills a saved descendant PID that Windows may have reused",()=>{
  const source=readFileSync(new URL(import.meta.url),"utf8");
  assert.doesNotMatch(source,/process\.kill\(pid,\s*"SIGKILL"\)/u);
});

async function waitForFile(path,closed,output){
  const deadline=Date.now()+8000;
  while(!existsSync(path)){
    if(closed.settled)assert.fail(`service exited before ready: ${await closed.promise}; ${output()}`);
    if(Date.now()>=deadline)assert.fail(`timed out waiting for ${path}: ${output()}`);
    await delay(20);
  }
}

function launch(mode="normal",environment={}){
  assert.ok(existsSync(hostPath),"build the pinned NativeResourceHost before running Windows lifecycle tests");
  const directory=mkdtempSync(join(tmpdir(),"stepmark-owned-service-"));
  const expectedSha256=readFileSync(`${hostPath}.sha256`,"ascii").trim();
  const child=spawn(process.execPath,[serviceRoot,directory,mode],{
    cwd:repositoryRoot,
    env:{...process.env,
      STEPMARK_NATIVE_RESOURCE_HOST:hostPath,
      STEPMARK_NATIVE_RESOURCE_HOST_SHA256:expectedSha256,
      ...environment
    },
    stdio:["pipe","pipe","pipe"],windowsHide:true
  });
  let output="";
  const append=chunk=>{output=(output+chunk.toString("utf8")).slice(-65536);};
  child.stdout.on("data",append);
  child.stderr.on("data",append);
  const closed={settled:false,promise:null};
  closed.promise=new Promise(resolveClose=>{
    child.once("close",(code,signal)=>{closed.settled=true;resolveClose({code,signal});});
  });
  return {child,directory,closed,output:()=>output};
}

async function ready(session){
  const path=join(session.directory,"ready.json");
  await waitForFile(path,session.closed,session.output);
  return JSON.parse(readFileSync(path,"utf8"));
}

async function cleanup(session){
  if(!session.closed.settled&&session.child.pid){
    try{process.kill(session.child.pid,"SIGKILL");}catch{}
  }
  await session.closed.promise;
  const readyPath=join(session.directory,"ready.json");
  if(existsSync(readyPath)){
    const state=JSON.parse(readFileSync(readyPath,"utf8"));
    await assertReaped(state);
  }
  rmSync(session.directory,{recursive:true,force:true});
}

async function stoppedNormally(session,stop){
  const state=await ready(session);
  await stop(state);
  const result=await session.closed.promise;
  assert.equal(result.code,0,session.output());
  await assertReaped(state);
  return state;
}

test("normal stop reaps the complete owned Web and Worker trees after host takeover",windowsOnly,async()=>{
  const session=launch();
  try{
    const state=await stoppedNormally(session,async()=>session.child.stdin.write("stop\n"));
    assert.ok(ownedPids(state).every(pid=>pid>0));
    const events=JSON.parse(readFileSync(join(session.directory,"events.json"),"utf8"));
    const hostReady=events.findIndex(event=>event.type==="host-ready");
    const workerStarted=events.findIndex(event=>event.type==="worker-started");
    assert.ok(hostReady>=0&&workerStarted>hostReady,"Worker must start after the first valid Job sample");
  }finally{await cleanup(session);}
});

test("stdin EOF is a normal owned-service stop",windowsOnly,async()=>{
  const session=launch();
  try{await stoppedNormally(session,async()=>session.child.stdin.end());}
  finally{await cleanup(session);}
});

test("SIGINT (Ctrl+C equivalent) cannot leave the owned tree behind",windowsOnly,async()=>{
  const session=launch();
  try{
    const state=await ready(session);
    process.kill(state.rootPid,"SIGINT");
    await session.closed.promise;
    await assertReaped(state);
  }finally{await cleanup(session);}
});

test("a manual restart has no survivors and creates one replacement service",windowsOnly,async()=>{
  const first=launch();
  let second=null;
  const samples=[await resourceSample("before",null)];
  try{
    const firstState=await ready(first);
    samples.push(await resourceSample("running-1",firstState));
    assert.equal(samples.at(-1).processCount,ownedPids(firstState).length);
    await stoppedNormally(first,async()=>first.child.stdin.write("stop\n"));
    samples.push(await resourceSample("stopped-1",firstState));
    assert.equal(samples.at(-1).processCount,0);
    second=launch();
    const state=await ready(second);
    samples.push(await resourceSample("running-2",state));
    assert.equal(samples.at(-1).processCount,ownedPids(state).length);
    await stoppedNormally(second,async()=>second.child.stdin.write("stop\n"));
    samples.push(await resourceSample("stopped-2",state));
    assert.equal(samples.at(-1).processCount,0);
    const events=JSON.parse(readFileSync(join(second.directory,"events.json"),"utf8"));
    assert.equal(events.filter(event=>event.type==="worker-started").length,1);
    assert.equal(state.rootPid,second.child.pid);
    console.log("STEPMARK_SERVICE_RESOURCE_SAMPLE "+JSON.stringify(samples));
  }finally{await cleanup(first);if(second)await cleanup(second);}
});

test("force-killing only the launcher root reaps Worker, Web and detached grandchildren",windowsOnly,async()=>{
  const session=launch();
  try{
    const state=await ready(session);
    process.kill(state.rootPid,"SIGKILL");
    await session.closed.promise;
    await assertReaped(state);
  }finally{await cleanup(session);}
});

test("an abnormal Worker exit fails the whole service and never restarts silently",windowsOnly,async()=>{
  const session=launch("crash-worker");
  try{
    const state=await ready(session);
    writeFileSync(join(session.directory,"crash-worker"),"exit");
    const result=await session.closed.promise;
    assert.equal(result.code,1,session.output());
    await assertReaped(state);
    const events=JSON.parse(readFileSync(join(session.directory,"events.json"),"utf8"));
    assert.equal(events.filter(event=>event.type==="worker-started").length,1);
    assert.ok(events.some(event=>event.type==="worker-exited"));
    assert.match(session.output(),/Worker/u);
  }finally{await cleanup(session);}
});

test("an abnormal Web exit also stops and reaps its owned Worker",windowsOnly,async()=>{
  const session=launch("crash-web");
  try{
    const state=await ready(session);
    writeFileSync(join(session.directory,"crash-web"),"exit");
    const result=await session.closed.promise;
    assert.equal(result.code,1,session.output());
    await assertReaped(state);
  }finally{await cleanup(session);}
});

test("a bad host pin fails closed before Web or Worker is created",windowsOnly,async()=>{
  const session=launch("normal",{STEPMARK_NATIVE_RESOURCE_HOST_SHA256:"0".repeat(64)});
  try{
    const result=await session.closed.promise;
    assert.equal(result.code,1);
    assert.equal(existsSync(join(session.directory,"ready.json")),false);
    assert.equal(existsSync(join(session.directory,"worker-tree.json")),false);
    assert.equal(existsSync(join(session.directory,"web-tree.json")),false);
    assert.match(session.output(),/RESOURCE_HOST_UNAVAILABLE/u);
  }finally{await cleanup(session);}
});

test("ServerManager ownership rejects duplicate start and its fallback kill reaps the tree",windowsOnly,async()=>{
  const directory=mkdtempSync(join(tmpdir(),"stepmark-manager-owner-"));
  const compiler=join(process.env.WINDIR,"Microsoft.NET","Framework64","v4.0.30319","csc.exe");
  const harness=join(directory,"manager-owner-harness.exe");
  const states=[];
  try{
    execFileSync(compiler,["/nologo","/target:exe","/codepage:65001",`/out:${harness}`,
      join(windowsDirectory,"OwnedServiceProcess.cs"),
      join(windowsDirectory,"test-fixtures","ManagerOwnershipHarness.cs")],{
      cwd:repositoryRoot,encoding:"utf8",timeout:20000,windowsHide:true
    });
    const output=execFileSync(harness,[process.execPath,serviceRoot,directory],{
      cwd:repositoryRoot,
      env:{...process.env,
        STEPMARK_NATIVE_RESOURCE_HOST:hostPath,
        STEPMARK_NATIVE_RESOURCE_HOST_SHA256:readFileSync(`${hostPath}.sha256`,"ascii").trim()
      },
      encoding:"utf8",timeout:15000,windowsHide:true
    });
    const treeLines=output.split(/\r?\n/u).filter(line=>line.startsWith("OWNED_TREE "));
    assert.equal(treeLines.length,2,output);
    for(const line of treeLines)states.push(JSON.parse(line.slice("OWNED_TREE ".length)));
    assert.match(output,/OWNER_RESULT generation=1 first=True duplicate=False samePid=True stopped=True/u);
    assert.match(output,/OWNER_RESULT generation=2 first=True duplicate=False samePid=True stopped=True/u);
    for(const state of states)await assertReaped(state);
  }finally{
    for(const state of states)await assertReaped(state);
    rmSync(directory,{recursive:true,force:true});
  }
});
