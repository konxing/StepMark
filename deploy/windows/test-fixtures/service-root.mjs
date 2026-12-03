import {spawn} from "node:child_process";
import {existsSync,readFileSync,writeFileSync} from "node:fs";
import {join,resolve} from "node:path";
import {runOwnedService} from "../service-lifetime.mjs";
import {identifyOwnedProcesses} from "./owned-process-observability.mjs";

const directory=resolve(process.argv[2]);
const mode=process.argv[3]??"normal";
const fixture=resolve(import.meta.dirname,"tree-fixture.mjs");
const events=[];
let hostPid=null;
let workerPid=null;

function record(event){
  events.push(event);
  if(event.type==="host-started")hostPid=event.pid;
  if(event.type==="worker-started")workerPid=event.pid;
  writeFileSync(join(directory,"events.json"),JSON.stringify(events));
  if(event.type==="ready"){
    const worker=JSON.parse(readFileSync(join(directory,"worker-tree.json"),"utf8"));
    const web=JSON.parse(readFileSync(join(directory,"web-tree.json"),"utf8"));
    writeFileSync(join(directory,"ready.json"),JSON.stringify(identifyOwnedProcesses({
      rootPid:process.pid,
      hostPid,
      workerPid,
      webPid:web.pid,
      workerDescendantPid:worker.descendantPid,
      webDescendantPid:web.descendantPid
    })));
    // Exercise ServerManager's root-only fallback without running a GUI. Native
    // ResourceHost continues running independently and must reclaim the tree.
    if(mode==="block")while(true){}
  }
}

function child(role){
  return spawn(process.execPath,[fixture,role,directory,mode],{
    cwd:directory,env:process.env,stdio:["pipe","pipe","pipe"],windowsHide:true
  });
}

try{
  const exitCode=await runOwnedService({
    memoryBytes:1024*1024*1024,
    startWorker:()=>child("worker"),
    startWeb:async({fail})=>{
      const web=child("web");
      const deadline=Date.now()+5000;
      while(!existsSync(join(directory,"worker-tree.json"))||!existsSync(join(directory,"web-tree.json"))){
        if(Date.now()>=deadline)throw new Error("fixture children did not become ready");
        await new Promise(resolveWait=>setTimeout(resolveWait,10));
      }
      let closing=false;
      web.once("exit",()=>{if(!closing)fail();});
      return {
        close:()=>{
          closing=true;
          if(web.exitCode!==null||web.signalCode!==null)return Promise.resolve();
          return new Promise(resolveClose=>{
            web.once("exit",resolveClose);
            web.stdin.write("stop\n");
          });
        }
      };
    },
    onEvent:record,
    onWorkerState:(state,pidOrCode)=>{
      record({type:`worker-${state}`,value:pidOrCode});
    },
    log:line=>console.log(line)
  });
  process.exit(exitCode);
}catch(error){
  console.error(error instanceof Error?error.message:"SERVICE_FIXTURE_FAILED");
  process.exit(1);
}
