import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {loadEnvConfig} from "@next/env";
import {config as loadEnvironment} from "dotenv";
import {z} from "zod";
import {resolveRuntimePaths} from "@stepmark/core/node/runtime-paths";
import {aiNetworkMode,aiProviderOptedIn,resolveAiProvider,type AiPurpose} from "../src/server/ai-gateway";
import {safeAiErrorCode,type AiNetworkMode} from "../src/server/ai-network";
import {verifyAiConnection} from "../src/server/setup-ai-diagnostic";
import {aiErrorMessage} from "../src/lib/ai-errors";

const inputSchema=z.strictObject({
  purpose:z.enum(["assistant","habit"]),
  config:z.strictObject({
    provider:z.enum(["deepseek","openai","openrouter","compatible","disabled"]),
    key:z.string().max(4096).optional(),
    model:z.string().max(100).optional(),
    endpoint:z.string().max(512).optional(),
    allowedHost:z.string().max(253).optional()
  }).nullish()
});

const result={
  version:1,
  status:"not_configured" as "not_configured"|"configured_unverified"|"verified"|"failed",
  code:"AI_NOT_CONFIGURED",
  network:null as AiNetworkMode|null,
  elapsedMs:null as number|null
};

async function readDraft(){
  const chunks:Buffer[]=[];
  let length=0;
  for await(const chunk of process.stdin){
    const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    length+=bytes.length;
    if(length>32*1024)throw new Error("AI_DIAGNOSTIC_INPUT_INVALID");
    chunks.push(bytes);
  }
  try{
    return inputSchema.parse(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))));
  }catch{throw new Error("AI_DIAGNOSTIC_INPUT_INVALID");}
}

function loadSettings(){
  const paths=resolveRuntimePaths(pathToFileURL(resolve(process.argv[1]!)));
  if(paths.layout){
    const loaded=loadEnvironment({path:paths.envFiles,quiet:true});
    if(loaded.error&&(loaded.error as NodeJS.ErrnoException).code!=="ENOENT"){
      throw new Error("AI_DIAGNOSTIC_CONFIGURATION_UNREADABLE");
    }
  }else{
    loadEnvConfig(resolve(paths.root,"apps/web"),false,{
      info(){},error(){throw new Error("AI_DIAGNOSTIC_CONFIGURATION_UNREADABLE");}
    });
  }
}

const diagnosticErrors:Readonly<Record<string,string>>=Object.freeze({
  AI_DIAGNOSTIC_INPUT_INVALID:"诊断参数无效，请更新 StepMark 向导和服务管理器。",
  AI_DIAGNOSTIC_CONFIGURATION_UNREADABLE:"读取安装配置失败，请检查配置文件和权限。",
  AI_DIAGNOSTIC_NEEDS_DATABASE:"请先完成数据库初始化，AI 测试需要通过 StepMark 的调用额度检查。",
  AI_DIAGNOSTIC_ADMISSION_FAILED:"无法检查 StepMark 的 AI 调用额度，请先检查数据库连接和迁移状态。",
  AI_DIAGNOSTIC_FAILED:"AI 诊断未完成，请检查项目依赖和服务器配置。"
});

async function main(){
  const flags=process.argv.slice(2);
  const recognized=new Set(["--status","--test","--stdin","--plain","--purpose=assistant","--purpose=habit"]);
  if(flags.some(flag=>!recognized.has(flag))||new Set(flags).size!==flags.length||
    (flags.includes("--status")&&flags.includes("--test"))||
    flags.filter(flag=>flag.startsWith("--purpose=")).length>1){
    throw new Error("AI_DIAGNOSTIC_INPUT_INVALID");
  }
  const draft=flags.includes("--stdin")?await readDraft():undefined;
  const purpose:AiPurpose=draft?.purpose??(flags.includes("--purpose=habit")?"habit":"assistant");
  loadSettings();
  const settings=draft?.config;
  const prefix=purpose==="assistant"?"AI_ASSISTANT_":"AI_HABIT_";
  // Staged credentials stay in this isolated object and never inherit any saved key.
  const environment=settings?{
    [prefix+"PROVIDER"]:settings.provider,
    [prefix+"API_KEY"]:settings.key,
    [prefix+"MODEL"]:settings.model,
    [prefix+"ENDPOINT"]:settings.endpoint,
    [prefix+"ALLOWED_HOST"]:settings.allowedHost
  }:process.env;
  if(!aiProviderOptedIn(purpose,environment))return;
  if(settings&&(!settings.key?.trim()||!settings.model?.trim()))throw new Error("AI_PROVIDER_NOT_CONFIGURED");
  const config=resolveAiProvider(purpose,environment);
  result.network=await aiNetworkMode(config);
  result.status="configured_unverified";
  result.code="AI_CONFIGURED_UNVERIFIED";
  if(!flags.includes("--test"))return;

  // Charge the same foreground capacity and daily budget as normal Web requests.
  const connectionString=process.env.DATABASE_URL;
  if(!connectionString)throw new Error("AI_DIAGNOSTIC_NEEDS_DATABASE");
  const [{PrismaPg},{PrismaClient},{withAiAdmission,AiCapacityError}]=await Promise.all([
    import("@prisma/adapter-pg"),import("../src/generated/prisma/client"),import("../src/server/ai-admission")
  ]);
  const adapter=new PrismaPg({
    connectionString,max:1,application_name:"stepmark-ai-diagnostic",connectionTimeoutMillis:2500,statement_timeout:2500
  });
  const database=new PrismaClient({adapter});
  const started=performance.now();
  try{
    await withAiAdmission(database,"foreground",AbortSignal.timeout(25_000),permit=>verifyAiConnection(config,permit));
  }catch(error){
    if(error instanceof AiCapacityError||safeAiErrorCode(error))throw error;
    throw new Error("AI_DIAGNOSTIC_ADMISSION_FAILED");
  }finally{
    await database.$disconnect();
    result.elapsedMs=Math.round(performance.now()-started);
  }
  result.status="verified";
  result.code="AI_VERIFIED";
}

void main().catch(error=>{
  result.status="failed";
  result.code=safeAiErrorCode(error)??(error instanceof Error&&Object.hasOwn(diagnosticErrors,error.message)
    ?error.message:"AI_DIAGNOSTIC_FAILED");
  process.exitCode=1;
}).then(()=>{
  if(process.argv.includes("--plain")){
    if(result.network){
      const labels={direct:"直接连接",environment_proxy:"环境变量代理",windows_proxy:"Windows 系统代理"};
      console.log("AI 连接方式："+labels[result.network]);
    }
    const statuses={not_configured:"尚未配置 AI 服务。",configured_unverified:"配置有效，可以手动测试连接。",
      verified:"JSON 验证成功，用时 "+result.elapsedMs+" 毫秒。",failed:"验证未通过。"};
    console.log("AI "+statuses[result.status]);
    if(result.status==="failed")console.log("AI "+(aiErrorMessage(result.code)??diagnosticErrors[result.code]));
    console.log("诊断代码："+result.code);
  }else console.log(JSON.stringify(result));
});
