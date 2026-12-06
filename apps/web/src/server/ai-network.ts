import {execFile} from "node:child_process";
import {lookup, type LookupAddress} from "node:dns";
import * as http from "node:http";
import {request} from "node:https";
import {BlockList, isIP} from "node:net";
import {win32} from "node:path";
import {Readable} from "node:stream";
import {aiErrorMessages} from "../lib/ai-errors";

type Environment=Record<string,string|undefined>;
type ProxyEnvironment={HTTPS_PROXY:string;NO_PROXY:string;HTTP_PROXY?:string};
export type AiNetworkMode="direct"|"environment_proxy"|"windows_proxy";

function proxyUrl(raw:string):string{
  try{
    const url=new URL(raw.includes("://")?raw:"http://"+raw);
    if(!["http:","https:"].includes(url.protocol)||!url.hostname||
      url.pathname!=="/"||url.search||url.hash)throw new Error();
    return url.href;
  }catch{throw new Error("AI_PROXY_INVALID");}
}

/** WinINET supports either a shared server or separate http= / https= entries. */
export function windowsHttpsProxy(server:string):string|undefined{
  const entries=server.split(";").map(value=>value.trim()).filter(Boolean);
  const https=entries.find(value=>/^https=/i.test(value));
  const shared=entries.find(value=>!/^\w+=/.test(value));
  const selected=https?.slice(6)||shared;
  return selected?proxyUrl(selected):undefined;
}

export function proxyEnvironment(env:Environment,windowsServer?:string):{
  mode:AiNetworkMode;proxy?:ProxyEnvironment
}{
  const explicit=env.https_proxy??env.HTTPS_PROXY;
  const server=explicit?.trim()||(explicit===undefined&&env.STEPMARK_USE_SYSTEM_PROXY!=="0"?
    windowsServer:undefined);
  if(!server)return {mode:"direct"};
  const address=explicit?.trim()?proxyUrl(server):windowsHttpsProxy(server);
  if(!address)return {mode:"direct"};
  const bypass=env.no_proxy??env.NO_PROXY;
  const noProxy=bypass?.trim()==="*"?"*":[bypass,"localhost","127.0.0.1","::1"].filter(Boolean).join(",");
  const httpProxy=env.http_proxy??env.HTTP_PROXY;
  return {mode:explicit?.trim()?"environment_proxy":"windows_proxy",
    proxy:{HTTPS_PROXY:address,NO_PROXY:noProxy,...(httpProxy?.trim()?{HTTP_PROXY:proxyUrl(httpProxy)}:{})}};
}

async function readWindowsProxy():Promise<string|undefined>{
  const systemRoot=process.env.SystemRoot;
  if(!systemRoot||!win32.isAbsolute(systemRoot))return undefined;
  const program=win32.join(systemRoot,"System32/WindowsPowerShell/v1.0/powershell.exe");
  const command="$settings = Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'; if ($settings.ProxyEnable -eq 1) { [Console]::Write([string]$settings.ProxyServer) }";
  return await new Promise(resolve=>{
    execFile(program,["-NoProfile","-NonInteractive","-Command",command],{
      windowsHide:true,timeout:2500,maxBuffer:4096,encoding:"utf8",
      env:{SystemRoot:systemRoot,WINDIR:systemRoot,NODE_ENV:"production"}
    },(error,stdout)=>resolve(error?undefined:stdout.trim()||undefined));
  });
}

let network:Promise<AiNetworkMode>|undefined;
/** Configure once before the first completion; no system settings are changed. */
export function configureAiNetwork():Promise<AiNetworkMode>{
  return network??=(async()=>{
    const env=process.env;
    const windowsServer=process.platform==="win32"&&env.https_proxy===undefined&&
      env.HTTPS_PROXY===undefined&&env.STEPMARK_USE_SYSTEM_PROXY!=="0"?
      await readWindowsProxy():undefined;
    const config=proxyEnvironment(env,windowsServer);
    if(!config.proxy)return config.mode;
    const setProxy=(http as typeof http&{
      setGlobalProxyFromEnv?:(env:ProxyEnvironment)=>()=>void
    }).setGlobalProxyFromEnv;
    if(setProxy)setProxy(config.proxy);
    else if(config.mode!=="environment_proxy"||
      !(process.execArgv.includes("--use-env-proxy")||env.NODE_USE_ENV_PROXY==="1")){
      throw new Error("AI_PROXY_RUNTIME_UNSUPPORTED");
    }
    return config.mode;
  })();
}

const specialIpv4 = new BlockList();
for(const [subnet,prefix] of [
  ["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],
  ["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.88.99.0",24],["192.168.0.0",16],
  ["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",3]
] as const)specialIpv4.addSubnet(subnet,prefix,"ipv4");

const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::",3,"ipv6");
const specialIpv6 = new BlockList();
for(const [subnet,prefix] of [["2001::",23],["2001:db8::",32],["2002::",16],["3fff::",20]] as const){
  specialIpv6.addSubnet(subnet,prefix,"ipv6");
}

export function publicAiAddress(address:string):boolean{
  const family=isIP(address);
  if(family===4)return !specialIpv4.check(address,"ipv4");
  return family===6&&globalIpv6.check(address,"ipv6")&&!specialIpv6.check(address,"ipv6");
}

/** A proxy can resolve a custom host on another network. Require an explicit direct route. */
export function customAiNetworkMode(host:string,mode:AiNetworkMode,env:Environment=process.env):"direct"{
  const bypass=(env.no_proxy??env.NO_PROXY??"").split(/[,\s]+/u).some(value=>
    [host,host+":443"].includes(value.toLowerCase()));
  if(mode!=="direct"&&!bypass)throw new Error("AI_CUSTOM_PROXY_UNSUPPORTED");
  return "direct";
}

/** Match Node fetch's NO_PROXY host and default HTTPS port rules for registered provider routes. */
export function providerAiNetworkMode(host:string,mode:AiNetworkMode,env:Environment=process.env):AiNetworkMode{
  if(mode==="direct")return mode;
  const bypass=(env.no_proxy??env.NO_PROXY??"").trim().toLowerCase();
  if(bypass==="*")return "direct";
  const direct=bypass.split(/[,\s]+/u).some(entry=>{
    const [,name,port]=/^(.+?)(?::(\d+))?$/u.exec(entry)??[];
    if(!name||(port&&Number(port)!==443))return false;
    const suffix=name.replace(/^\*?\./u,"");
    return host===suffix||host.endsWith("."+suffix);
  });
  return direct?"direct":mode;
}

/** Bind the actual TLS dial to checked DNS answers while preserving hostname verification. */
export function requestCustomAi(url:URL,body:string,headers:Record<string,string>,signal:AbortSignal):Promise<Response>{
  return new Promise((resolve,reject)=>{
    const child=request(url,{
      method:"POST",agent:false,rejectUnauthorized:true,signal,maxHeaderSize:16*1024,
      headers:{...headers,"Content-Length":Buffer.byteLength(body),"Accept-Encoding":"identity"},
      lookup(host,options,done){
        lookup(host,{all:true},(error,answers)=>{
          if(error){done(error,"",0);return;}
          if(!answers.length||answers.some(entry=>!publicAiAddress(entry.address))){
            done(new Error("AI_ENDPOINT_NETWORK_BLOCKED"),"",0);return;
          }
          const results=options.family?answers.filter(entry=>entry.family===options.family):answers;
          const first=results[0];
          if(!first){done(new Error("AI_DNS_FAILED"),"",0);return;}
          if(options.all)done(null,results as LookupAddress[],0);
          else done(null,first.address,first.family);
        });
      }
    },incoming=>{
      const status=incoming.statusCode??502;
      try{
        // No implicit redirects or retries. The same bounded reader handles both transports.
        const bodyless=[204,205,304].includes(status);
        if(bodyless)incoming.destroy();
        const responseHeaders=new Headers();
        for(const [name,value] of Object.entries(incoming.headers)){
          if(typeof value==="string")responseHeaders.append(name,value);
          else if(value)for(const item of value)responseHeaders.append(name,item);
        }
        resolve(new Response(bodyless?null:Readable.toWeb(incoming) as ReadableStream<Uint8Array>,{
          status,headers:responseHeaders
        }));
      }catch(error){incoming.destroy();reject(error);}
    });
    child.on("error",reject);
    child.end(body);
  });
}

/** Only fixed codes leave the server; upstream bodies and keys stay private. */
export function safeAiErrorCode(error:unknown):string|undefined{
  let current=error;
  for(let depth=0;depth<5&&current&&typeof current==="object";depth++){
    const item=current as {message?:unknown;name?:unknown;code?:unknown;cause?:unknown};
    if(typeof item.message==="string"&&Object.hasOwn(aiErrorMessages,item.message))return item.message;
    if(item.name==="TimeoutError"||item.name==="AbortError")return "AI_TIMEOUT";
    if(typeof item.code==="string"){
      if(["ENOTFOUND","EAI_AGAIN"].includes(item.code))return "AI_DNS_FAILED";
      if(["EACCES","EPERM"].includes(item.code))return "AI_NETWORK_BLOCKED";
      if(item.code==="ECONNREFUSED")return "AI_CONNECTION_REFUSED";
      if(item.code==="ETIMEDOUT"||/^UND_ERR_.*TIMEOUT$/.test(item.code))return "AI_TIMEOUT";
      if(/^(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_(?:VERIFY|GET_ISSUER)|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT)/.test(item.code))return "AI_TLS_FAILED";
    }
    current=item.cause;
  }
  return undefined;
}
