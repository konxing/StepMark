import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {loadEnvConfig} from "@next/env";
import {config as loadEnvironment} from "dotenv";
import {z} from "zod";
import {resolveRuntimePaths} from "@stepmark/core/node/runtime-paths";
import {AiHttpError,aiNetworkMode,aiProviderOptedIn,resolveAiProvider,type AiDiagnosticTarget,type AiPurpose} from "../src/server/ai-gateway";
import {normalizeAiEndpoint} from "../src/server/ai-endpoint";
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
  version:2,
  status:"not_configured" as "not_configured"|"configured_unverified"|"verified"|"failed",
  code:"AI_NOT_CONFIGURED",
  stage:"configuration",
  target:null as AiDiagnosticTarget|null,
  network:null as AiNetworkMode|null,
  httpStatus:null as number|null,
  providerCode:null as string|null,
  authenticated:false,
  elapsedMs:null as number|null
};
const started=performance.now();
const testRequested=process.argv.includes("--test");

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
const failureStages:Readonly<Record<string,string>>=Object.freeze({
  AI_ENDPOINT_INVALID:"endpoint",
  AI_ENDPOINT_HOST_MISMATCH:"policy",
  AI_ENDPOINT_PLAN_RESTRICTED:"policy",
  AI_ENDPOINT_NETWORK_BLOCKED:"policy",
  AI_CUSTOM_PROXY_UNSUPPORTED:"proxy",
  AI_PROXY_INVALID:"proxy",
  AI_PROXY_AUTHENTICATION_FAILED:"proxy",
  AI_PROXY_RUNTIME_UNSUPPORTED:"proxy",
  AI_DNS_FAILED:"dns",
  AI_TLS_FAILED:"tls",
  AI_NETWORK_BLOCKED:"network",
  AI_CONNECTION_FAILED:"network",
  AI_CONNECTION_REFUSED:"network",
  AI_TIMEOUT:"network",
  AI_AUTHENTICATION_FAILED:"authentication",
  AI_PROVIDER_ACCESS_DENIED:"provider_access",
  AI_MODEL_UNAVAILABLE:"model_or_endpoint",
  AI_ENDPOINT_OR_MODEL_UNAVAILABLE:"model_or_endpoint",
  AI_INSUFFICIENT_BALANCE:"provider_access",
  AI_RATE_LIMITED:"provider_access",
  AI_UPSTREAM_FAILED:"provider_response",
  AI_RESPONSE_INVALID:"structured_output",
  AI_RESPONSE_CONTENT_INVALID:"structured_output",
  AI_RESPONSE_INVALID_JSON:"structured_output",
  AI_RESPONSE_TOO_LARGE:"structured_output",
  AI_RESPONSE_INCOMPLETE:"structured_output",
  AI_RESPONSE_TRUNCATED:"structured_output",
  AI_RESPONSE_UNEXPECTED_JSON:"structured_output",
  AI_DIAGNOSTIC_NEEDS_DATABASE:"admission",
  AI_DIAGNOSTIC_ADMISSION_FAILED:"admission",
  AI_DAILY_LIMIT:"admission",
  AI_CAPACITY_EXCEEDED:"admission"
});
const stageLabels:Readonly<Record<string,string>>=Object.freeze({
  configuration:"配置",endpoint:"地址解析",policy:"安全策略",proxy:"代理",dns:"DNS",tls:"TLS",network:"网络",
  authentication:"API 鉴权",provider_access:"服务商权限与额度",model_or_endpoint:"模型与接口",
  provider_response:"服务商响应",structured_output:"结构化输出",admission:"调用额度",ready:"可测试"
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
    [prefix+"ALLOWED_HOST"]:settings.allowedHost??(settings.provider==="compatible"&&settings.endpoint
      ?normalizeAiEndpoint(settings.endpoint).hostname:undefined)
  }:process.env;
  if(!aiProviderOptedIn(purpose,environment))return;
  if(settings&&(!settings.key?.trim()||!settings.model?.trim()))throw new Error("AI_PROVIDER_NOT_CONFIGURED");
  const config=resolveAiProvider(purpose,environment,target=>{result.target=target;});
  result.network=await aiNetworkMode(config);
  result.status="configured_unverified";
  result.code="AI_CONFIGURED_UNVERIFIED";
  result.stage="ready";
  if(!testRequested)return;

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
  try{
    await withAiAdmission(database,"foreground",AbortSignal.timeout(25_000),permit=>verifyAiConnection(config,permit,status=>{
      result.httpStatus=status;
      result.authenticated=status>=200&&status<300;
    }));
  }catch(error){
    if(error instanceof AiCapacityError||safeAiErrorCode(error))throw error;
    throw new Error("AI_DIAGNOSTIC_ADMISSION_FAILED");
  }finally{
    await database.$disconnect();
  }
  result.status="verified";
  result.code="AI_VERIFIED";
  result.stage="structured_output";
}

void main().catch(error=>{
  result.status="failed";
  result.code=safeAiErrorCode(error)??(error instanceof Error&&Object.hasOwn(diagnosticErrors,error.message)
    ?error.message:"AI_DIAGNOSTIC_FAILED");
  result.stage=failureStages[result.code]??"configuration";
  if(error instanceof AiHttpError){
    result.httpStatus=error.status;
    result.providerCode=error.providerCode;
  }
  process.exitCode=1;
}).then(()=>{
  if(testRequested)result.elapsedMs=Math.round(performance.now()-started);
  if(process.argv.includes("--plain")){
    if(result.target){
      console.log("AI 服务商："+result.target.provider);
      if(result.target.model)console.log("AI 模型："+result.target.model);
      if(result.target.endpoint)console.log("AI 实际请求地址："+result.target.endpoint);
    }
    if(result.network){
      const labels={direct:"直接连接",environment_proxy:"环境变量代理",windows_proxy:"Windows 系统代理"};
      console.log("AI 连接方式："+labels[result.network]);
    }
    const statuses={not_configured:"尚未配置 AI 服务。",configured_unverified:"配置有效，可以手动测试连接。",
      verified:"JSON 验证成功，用时 "+result.elapsedMs+" 毫秒。",failed:"验证未通过。"};
    console.log("AI "+statuses[result.status]);
    if(result.status==="failed")console.log("AI "+(aiErrorMessage(result.code)??diagnosticErrors[result.code]));
    if(result.status==="failed")console.log("AI 失败阶段："+stageLabels[result.stage]);
    if(result.httpStatus!==null)console.log("AI HTTP 状态："+result.httpStatus);
    if(result.providerCode)console.log("AI 服务商代码："+result.providerCode);
    if(result.authenticated&&result.status==="failed")console.log("AI 已收到成功的 HTTP 响应，连接验证尚未完成。");
    if(result.elapsedMs!==null)console.log("AI 诊断耗时："+result.elapsedMs+" 毫秒");
    console.log("诊断代码："+result.code);
  }else console.log(JSON.stringify(result));
});
