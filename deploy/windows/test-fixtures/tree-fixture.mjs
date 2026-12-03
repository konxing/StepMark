import {spawn} from "node:child_process";
import {existsSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {createInterface} from "node:readline";

const [role,directory,mode]=process.argv.slice(2);
if(!["web","worker"].includes(role)||!directory)throw new Error("invalid fixture arguments");

// Deliberately detach a grandchild. The production Job Object, not this fixture,
// must reclaim it when the owning service stops or fails.
const descendant=spawn(process.execPath,["-e","setInterval(() => {}, 1000)"],{
  detached:true,stdio:"ignore",windowsHide:true
});
descendant.unref();
writeFileSync(join(directory,`${role}-tree.json`),JSON.stringify({
  pid:process.pid,
  descendantPid:descendant.pid
}));

const control=createInterface({input:process.stdin});
control.on("line",line=>{if(line.trim()==="stop")process.exit(0);});
control.on("close",()=>process.exit(0));

const trigger=join(directory,`crash-${role}`);
setInterval(()=>{
  if((mode===`crash-${role}`||mode==="block")&&existsSync(trigger))process.exit(23);
},20);
setInterval(()=>{},1000);
