import {spawn} from "node:child_process";
import {existsSync} from "node:fs";
import {createServer} from "node:http";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import nextEnvironment from "@next/env";
import {config as loadEnvironment} from "dotenv";
import {resolveRuntimePaths} from "../../packages/core/node/runtime-paths.mjs";
import {checkDatabase,holdWindowsServiceDatabaseLock} from "../../apps/web/scripts/check-database.mjs";
import {validateProductionEnv} from "../../apps/web/scripts/production-preflight.mjs";
import {runtimeResourceSnapshot} from "../../apps/web/scripts/runtime-resource-snapshot.mjs";
import {runOwnedService} from "./service-lifetime.mjs";

const windowsDirectory=dirname(fileURLToPath(import.meta.url));
const paths=resolveRuntimePaths(import.meta.url);
const webDirectory=resolve(windowsDirectory,"../../apps/web");
const host="127.0.0.1";
const port=8080;
const localOrigin=`http://${host}:${port}`;
const forwardedHeaders=["forwarded","x-forwarded-host","x-forwarded-proto","x-forwarded-port","x-forwarded-for","cf-connecting-ip","cf-ray","cf-visitor"];

async function run(){
  if(!existsSync(resolve(webDirectory,".next/BUILD_ID"))){
    throw new Error("缺少网页生产构建，请先在项目目录执行 npm run build。");
  }
  process.env.NODE_ENV="production";
  if(paths.layout){
    const loaded=loadEnvironment({path:paths.envFiles,quiet:true});
    if(loaded.error)throw new Error("读取安装配置失败。");
  }else{
    nextEnvironment.loadEnvConfig(webDirectory,false,{
      info(){},
      error(){console.error("读取网站环境配置失败。");}
    });
  }
  if(paths.layout&&existsSync(resolve(paths.root,"stepmark-setup.json")))process.env.STEPMARK_SETUP_BUILD="1";
  delete process.env.NODE_OPTIONS;
  delete process.env.NODE_PATH;
  const localOnly=!process.argv.includes("--public");
  if(localOnly&&(process.env.STEPMARK_INGRESS_MODE==="windows-loopback"||process.env.APP_ORIGIN==="https://stepmark.xin")){
    throw new Error("现有配置使用公网回源模式，需要明确选择公网回源后启动。");
  }
  process.env.STEPMARK_INGRESS_MODE=localOnly?"windows-local":"windows-loopback";
  process.env.APP_ORIGIN=localOnly?localOrigin:"https://stepmark.xin";
  // The local launcher does not infer which process rewrote a client IP header.
  delete process.env.TRUSTED_CLIENT_IP_HEADER;
  validateProductionEnv(process.env,{windowsLoopback:true});
  let databaseLease;
  try{
    databaseLease=await holdWindowsServiceDatabaseLock();
    await checkDatabase();
  }catch(error){
    await databaseLease?.release();
    if(error?.message==="WINDOWS_DB_MIGRATING")
      throw new Error("数据库未就绪，目标库正在维护。请等待安装向导完成后再启动。");
    throw new Error("数据库未就绪，请检查连接、版本迁移和运行账户权限。");
  }
  console.log("配置与数据库检查通过。");

  return runOwnedService({
    awaitWorkerReady:true,
    startWorker(){
      if(databaseLease.lost)throw new Error("数据库未就绪，与数据库的保护连接已中断。");
      return spawn(process.execPath,[
        "--import","tsx",
        "scripts/run-model-fit-jobs.ts",
        "--loop","--report-ready","--retention"
      ],{
        cwd:webDirectory,env:process.env,shell:false,windowsHide:true,
        stdio:["pipe","pipe","pipe"]
      });
    },
    async startWeb({fail}){
      if(databaseLease.lost)throw new Error("数据库未就绪，与数据库的保护连接已中断。");
      databaseLease.onLost(fail);
      const {default:next}=await import("next");
      const app=next({dir:webDirectory,dev:false,hostname:host,port});
      const closeWeb=async()=>{
        try{await app.close();}
        finally{
          // Next's built route modules share the single Web pool in this process.
          await globalThis.stepmarkPrisma?.$disconnect();
        }
      };
      try{await app.prepare();}
      catch(error){
        try{await closeWeb();}catch{}
        throw error;
      }
      const handle=app.getRequestHandler();
      const site=createServer((request,response)=>{
        if(localOnly&&(!request.url?.startsWith("/")||request.url.startsWith("//")||
          request.headers.host!==`${host}:${port}`||forwardedHeaders.some(name=>request.headers[name]!==undefined))){
          response.writeHead(421,{"Cache-Control":"no-store"});
          response.end("Open "+localOrigin+" to use this StepMark server.");
          return;
        }
        // Next production builds may include upgrade-insecure-requests. Local HTTP
        // stays on loopback even when the build was compiled for production HTTPS.
        if(localOnly){
          const setHeader=response.setHeader.bind(response);
          response.setHeader=(name,value)=>{
            if(name.toLowerCase()==="content-security-policy"&&typeof value==="string"){
              value=value.split(";").filter(directive=>directive.trim()!=="upgrade-insecure-requests").join(";");
            }
            return setHeader(name,value);
          };
        }
        void handle(request,response).catch(()=>{
          if(!response.headersSent)response.statusCode=500;
          response.end("StepMark request failed");
        });
      });
      try{
        await new Promise((resolveListen,rejectListen)=>{
          site.once("error",rejectListen);
          site.listen(port,host,()=>{
            site.removeListener("error",rejectListen);
            resolveListen();
          });
        });
      }catch{
        try{await closeWeb();}catch{}
        throw new Error("无法监听 127.0.0.1:8080，请检查端口占用。");
      }
      site.on("error",fail);
      console.log("StepMark 正在监听 "+localOrigin+" · "+(localOnly?"本机模式":"公网回源模式"));
      return {
        close:()=>new Promise((resolveClose,rejectClose)=>{
          site.close(closeError=>{
            void closeWeb().then(
              ()=>closeError?rejectClose(closeError):resolveClose(),
              rejectClose
            );
          });
          site.closeIdleConnections();
        })
      };
    },
    onWorkerState(state,value){
      console.log(`STEPMARK_WORKER ${state} ${value}`);
    },
    onEvent(event){
      if(process.env.STEPMARK_RESOURCE_DIAGNOSTICS==="1"&&(event.type==="ready"||event.type==="stopped")){
        console.log("STEPMARK_WEB_RESOURCES "+JSON.stringify({event:event.type,...runtimeResourceSnapshot()}));
      }
    },
    log:line=>console.log(line)
  }).finally(()=>databaseLease.release());
}

void run().then(
  code=>process.exit(code),
  error=>{
    const message=error instanceof Error?error.message:"启动失败";
    const safe=/^(?:缺少网页|数据库未就绪|无法监听|现有配置使用公网回源模式)/u.test(message)||
      /^[A-Z_ /]+(?:sslmode)? is missing or unsafe for production$/u.test(message)||
      ["RESOURCE_HOST_UNAVAILABLE","WORKER_START_FAILED","WEB_START_FAILED"].includes(message);
    if(message==="RESOURCE_HOST_UNAVAILABLE"){
      console.error("进程回收宿主不可用或校验失败。请运行 deploy/windows/build-manager.ps1，并保留宿主及其 SHA256 pin。");
    }else if(message==="WORKER_START_FAILED"){
      console.error("后台 Worker 启动失败，网站与 Worker 均未继续运行。");
    }else{
      console.error(safe?message:"网站启动失败，请检查构建和服务配置。");
    }
    process.exit(1);
  }
);
