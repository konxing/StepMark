import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {readFileSync,statSync} from "node:fs";
import {dirname,isAbsolute} from "node:path";
import {createInterface} from "node:readline";
import {StringDecoder} from "node:string_decoder";
import {
  resolveRuntimePaths,
  resolveWindowsResourceHost
} from "../../packages/core/node/runtime-paths.mjs";

const DEFAULT_SERVICE_MEMORY_BYTES=2*1024*1024*1024;
const MIN_SERVICE_MEMORY_BYTES=256*1024*1024;
const MAX_SERVICE_MEMORY_BYTES=8*1024*1024*1024;
const HOST_READY_TIMEOUT_MS=5000;
const GRACEFUL_STOP_TIMEOUT_MS=6000;
const MAX_WORKER_LINE=2048;
const MAX_WORKER_DIAGNOSTICS=16*1024;

function unavailable(){
  return new Error("RESOURCE_HOST_UNAVAILABLE");
}

function verifiedResourceHost(){
  if(process.platform!=="win32")throw unavailable();
  let resolved;
  try{
    resolved=resolveWindowsResourceHost(resolveRuntimePaths());
    if(!isAbsolute(resolved.binaryPath)||!/^[0-9a-f]{64}$/u.test(resolved.expectedSha256))throw unavailable();
    const metadata=statSync(resolved.binaryPath);
    if(!metadata.isFile()||metadata.size<=0||metadata.size>16*1024*1024)throw unavailable();
    const digest=createHash("sha256").update(readFileSync(resolved.binaryPath)).digest("hex");
    if(digest!==resolved.expectedSha256)throw unavailable();
    return resolved;
  }catch{
    throw unavailable();
  }
}

function safeWorkerText(value){
  return value
    .replace(/(?:postgres(?:ql)?:\/\/\S+|\bsk-[a-z0-9_-]{12,}|\bBearer\s+\S+)/giu,"[已隐去]")
    .slice(0,MAX_WORKER_LINE);
}

class BoundedWorkerDiagnostics {
  constructor(onLine,redact){
    this.onLine=onLine;
    this.redact=redact;
    this.decoder=new StringDecoder("utf8");
    this.pending="";
    this.retained="";
  }

  push(chunk){
    this.consume(this.decoder.write(chunk));
  }

  finish(){
    this.consume(this.decoder.end());
    if(this.pending)this.record(this.pending);
    this.pending="";
  }

  consume(text){
    let start=0;
    for(let index=0;index<=text.length;index++){
      if(index!==text.length&&text[index]!=="\n")continue;
      const complete=index<text.length;
      const part=text.slice(start,index);
      start=index+1;
      if(complete){
        this.record(this.pending+part);
        this.pending="";
      }else{
        this.pending+=part;
        if(this.pending.length>MAX_WORKER_LINE)this.pending=this.pending.slice(0,MAX_WORKER_LINE);
      }
    }
  }

  record(line){
    const safe=safeWorkerText(this.redact(line.replace(/\r$/u,"")));
    if(!safe)return;
    this.retained=(this.retained+safe+"\n").slice(-MAX_WORKER_DIAGNOSTICS);
    this.onLine("[worker] "+safe);
  }

  snapshot(){
    return this.retained.trim();
  }
}

function redactWorkerSecrets(){
  const secrets=new Set();
  for(const [name,value] of Object.entries(process.env)){
    if(!value||!/(?:KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL|DIRECT_URL|EMAIL)$/iu.test(name))continue;
    for(const candidate of [value,encodeURIComponent(value)])if(candidate.length>=3)secrets.add(candidate);
    if(/^(?:DATABASE_URL|DIRECT_URL)$/iu.test(name)){
      try{
        const {password}=new URL(value);
        for(const candidate of [password,decodeURIComponent(password)])if(candidate.length>=3)secrets.add(candidate);
      }catch{}
    }
  }
  const ordered=[...secrets].sort((a,b)=>b.length-a.length);
  return line=>ordered.reduce((clean,secret)=>clean.replaceAll(secret,"[已隐去]"),line);
}

function hostEnvironment(){
  const environment={NODE_ENV:process.env.NODE_ENV??"production"};
  for(const key of ["PATH","SystemRoot","SystemDrive","windir"]){
    if(process.env[key]!==undefined)environment[key]=process.env[key];
  }
  return environment;
}

function delay(ms){
  return new Promise(resolveWait=>setTimeout(resolveWait,ms));
}

async function boundedClose(action){
  let timer;
  try{
    return await Promise.race([
      Promise.resolve().then(action),
      new Promise(resolveWait=>{timer=setTimeout(()=>resolveWait("timeout"),GRACEFUL_STOP_TIMEOUT_MS);})
    ]);
  }finally{
    clearTimeout(timer);
  }
}

/**
 * Own exactly one Web/Worker generation. The caller must process.exit() with the
 * returned code: the external host then observes the root exit and terminates
 * every remaining process in the Job Object, including detached descendants.
 */
export async function runOwnedService(options){
  const memoryBytes=options.memoryBytes??DEFAULT_SERVICE_MEMORY_BYTES;
  if(!Number.isSafeInteger(memoryBytes)||memoryBytes<MIN_SERVICE_MEMORY_BYTES||memoryBytes>MAX_SERVICE_MEMORY_BYTES){
    throw unavailable();
  }
  const log=options.log??(line=>console.log(line));
  const onEvent=options.onEvent??(()=>{});
  const onWorkerState=options.onWorkerState??(()=>{});
  let host=null;
  let worker=null;
  let web=null;
  let hostReady=false;
  let workerClosed=false;
  let workerCloseResolve=null;
  let stopping=false;
  let exitCode=0;
  let startupError=null;
  let closeStarted=false;
  let resolveDone;
  const done=new Promise(resolveDoneValue=>{resolveDone=resolveDoneValue;});
  const requestStop=(code,message)=>{
    if(message)log(message);
    if(!stopping){
      stopping=true;
      exitCode=code;
      resolveDone();
    }else if(code!==0){
      exitCode=code;
    }
  };
  const failWeb=()=>requestStop(1,"网站进程异常，正在停止整个服务。");
  const control=createInterface({input:process.stdin});
  const stopFromInput=()=>requestStop(0,"正在停止网站与后台 Worker。");
  control.on("line",line=>{if(line.trim()==="stop")stopFromInput();});
  control.on("close",stopFromInput);
  process.once("SIGINT",stopFromInput);
  process.once("SIGTERM",stopFromInput);

  try{
    const binary=verifiedResourceHost();
    host=spawn(binary.binaryPath,[String(process.pid),String(memoryBytes)],{
      cwd:dirname(binary.binaryPath),env:hostEnvironment(),shell:false,windowsHide:true,
      stdio:["pipe","pipe","pipe"]
    });
    host.stdin.on("error",()=>{});
    onEvent({type:"host-started",pid:host.pid});
    let resolveReady;
    let rejectReady;
    const ready=new Promise((resolveReadyValue,rejectReadyValue)=>{
      resolveReady=resolveReadyValue;
      rejectReady=rejectReadyValue;
    });
    let hostError=null;
    let pending="";
    const onHostUnavailable=()=>{
      if(!hostError)hostError=unavailable();
      if(!hostReady)rejectReady(hostError);
      else if(!stopping)requestStop(1,"进程回收宿主异常退出，正在停止服务。");
    };
    host.once("error",onHostUnavailable);
    host.once("close",onHostUnavailable);
    host.stderr.on("data",()=>{});
    host.stdout.on("data",chunk=>{
      pending=(pending+chunk.toString("utf8")).slice(-4096);
      const lines=pending.split(/\r?\n/u);
      pending=lines.pop()??"";
      for(const line of lines){
        if(!/^(\d+) (\d+)$/u.test(line))continue;
        if(!hostReady){
          hostReady=true;
          resolveReady();
        }
      }
    });
    let readyTimer;
    try{
      await Promise.race([
        ready,
        new Promise((_,reject)=>{readyTimer=setTimeout(()=>reject(unavailable()),HOST_READY_TIMEOUT_MS);})
      ]);
    }finally{
      clearTimeout(readyTimer);
    }
    onEvent({type:"host-ready"});

    if(!stopping){
      worker=options.startWorker();
      if(!worker||!Number.isSafeInteger(worker.pid)||worker.pid<=0||!worker.stdin)throw new Error("WORKER_START_FAILED");
      onEvent({type:"worker-started",pid:worker.pid});
      let workerReportedReady=false;
      const redact=redactWorkerSecrets();
      const diagnostics=new BoundedWorkerDiagnostics(line=>{
        if(line==="[worker] STEPMARK_WORKER_READY 1"){
          if(options.awaitWorkerReady&&!workerReportedReady&&!workerClosed&&!stopping){
            workerReportedReady=true;
            onWorkerState("ready",worker.pid);
          }
          return;
        }
        log(line);
      },redact);
      worker.stdout?.on("data",chunk=>diagnostics.push(chunk));
      worker.stderr?.on("data",chunk=>diagnostics.push(chunk));
      worker.stdin.on("error",()=>{});
      worker.once("close",(code,signal)=>{
        workerClosed=true;
        diagnostics.finish();
        if(workerCloseResolve)workerCloseResolve();
        if(!stopping){
          const diagnostic=diagnostics.snapshot();
          onWorkerState("exited",typeof code==="number"?code:-1);
          log(`后台 Worker 异常退出（代码 ${typeof code==="number"?code:signal??"未知"}），正在停止整个服务。`);
          if(diagnostic)log("最近 Worker 诊断（最多 16 KiB）：\n"+diagnostic);
          requestStop(1);
        }
      });
      worker.once("error",()=>requestStop(1,"后台 Worker 启动失败，正在停止服务。"));
      await new Promise((resolveSpawn,rejectSpawn)=>{
        const spawned=()=>{
          worker.removeListener("error",spawnFailed);
          resolveSpawn();
        };
        const spawnFailed=()=>{
          worker.removeListener("spawn",spawned);
          rejectSpawn(new Error("WORKER_START_FAILED"));
        };
        worker.once("spawn",spawned);
        worker.once("error",spawnFailed);
      });
      if(!workerClosed)onWorkerState("running",worker.pid);
    }

    if(!stopping){
      web=await options.startWeb({fail:failWeb});
      if(!web||typeof web.close!=="function")throw new Error("WEB_START_FAILED");
      if(!stopping){
        onEvent({type:"ready"});
        await done;
      }
    }
  }catch(error){
    startupError=error;
    requestStop(1);
  }

  const closeTasks=[];
  if(worker&&!workerClosed){
    closeTasks.push(boundedClose(async()=>{
      try{worker.stdin.write("stop\n");}catch{}
      await new Promise(resolveClosed=>{
        if(workerClosed){
          resolveClosed();
          return;
        }
        workerCloseResolve=resolveClosed;
      });
    }));
  }
  if(web&&!closeStarted){
    closeStarted=true;
    closeTasks.push(boundedClose(()=>web.close()));
  }
  const closeResults=await Promise.all(closeTasks.map(task=>task.catch(()=>"failed")));
  if(closeResults.some(result=>result==="timeout"||result==="failed")&&exitCode===0)exitCode=1;
  if(worker)onWorkerState("stopped",0);
  if(exitCode!==0)log("网站与后台 Worker 已停止，服务处于失败/停止状态。");
  else log("网站与后台 Worker 已停止。");
  onEvent({type:"stopped",code:exitCode});

  control.close();
  process.stdin.pause();
  process.removeListener("SIGINT",stopFromInput);
  process.removeListener("SIGTERM",stopFromInput);
  if(host&&!hostReady){
    host.kill();
    await Promise.race([new Promise(resolveClosed=>host.once("close",resolveClosed)),delay(1000)]);
  }
  if(startupError)throw startupError;
  return exitCode;
}
