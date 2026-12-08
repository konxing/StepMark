import {z} from "zod";
import {aiProviderCatalog} from "@stepmark/contracts";
import {namedAiEndpoints,normalizeAiEndpoint,requireAiEndpointPolicy} from "./ai-endpoint";
import {configureAiNetwork,customAiNetworkMode,providerAiNetworkMode,requestCustomAi,safeAiErrorCode} from "./ai-network";
import type {AiCompletionDiagnostics} from "./ai-completion-contract";

/**
 * The server owns AI credentials and egress policy. Neither a client request nor
 * an LLM response may choose the destination. This module has no Next.js/Prisma
 * dependencies so the same backend can serve WeChat and future native clients.
 */
export type AiPurpose="assistant"|"habit";
export type AiProviderConfig={key:string;model:string;url:string};
export type AiAdmission = { markSent(timeoutMs: number): void };
export type AiDiagnosticTarget = {provider:string;endpoint:string|null;model:string|null};
type Environment=Record<string,string|undefined>;
const modelPattern=/^[a-zA-Z0-9._:/-]{1,100}$/;
const providerFields=["PROVIDER","API_KEY","MODEL","ENDPOINT","ALLOWED_HOST"] as const;

function providerStyle(url:URL){
  for(const [name,endpoint] of namedAiEndpoints){
    if(url.href===endpoint)return name;
  }
  const {hostname,pathname}=url;
  if(pathname==="/compatible-mode/v1/chat/completions"&&
     /^[a-z0-9-]+\.(cn-beijing|ap-southeast-1|us-east-1|cn-hongkong)\.maas\.aliyuncs\.com$/u.test(hostname))return "qwen";
  return aiProviderCatalog.officialRoutes.find(route =>
    route.hosts.includes(hostname) && pathname === route.basePath + "/chat/completions")?.style ?? "custom";
}

async function networkFor(url:URL,style:string){
  const mode=await configureAiNetwork();
  return style==="custom"?customAiNetworkMode(url.hostname,mode):providerAiNetworkMode(url.hostname,mode);
}

export async function aiNetworkMode(config:AiProviderConfig){
  const url=normalizeAiEndpoint(config.url);
  requireAiEndpointPolicy(url,url.hostname);
  return networkFor(url,providerStyle(url));
}

/** Custom OpenAI-compatible endpoints are an explicit server-admin opt-in. */
export function validateCompatibleEndpoint(raw:string,allowedHost:string):string{
  const url=normalizeAiEndpoint(raw);
  requireAiEndpointPolicy(url,allowedHost);
  return url.href;
}

function selectedGroup(purpose:AiPurpose,env:Environment){
  const hasSettings=(prefix:string)=>providerFields.some(field=>Boolean(env[prefix+field]?.trim()));
  return purpose==="assistant"&&hasSettings("AI_ASSISTANT_")?"AI_ASSISTANT_":"AI_HABIT_";
}

export function aiProviderOptedIn(purpose:AiPurpose,env:Environment):boolean{
  const prefix=selectedGroup(purpose,env);
  return env[prefix+"PROVIDER"]?.trim()!=="disabled"&&
    (providerFields.some(field=>Boolean(env[prefix+field]?.trim()))||Boolean(env.DEEPSEEK_API_KEY?.trim()));
}

export function resolveAiProvider(purpose:AiPurpose,env:Environment=process.env,
    onTarget?:(target:AiDiagnosticTarget)=>void):AiProviderConfig{
  // Resolve a complete configuration together. Inheriting individual fields
  // could send a habit provider's key to a different assistant provider.
  const prefix=selectedGroup(purpose,env);
  const hasSettings=providerFields.some(field=>Boolean(env[prefix+field]?.trim()));
  const provider=env[prefix+"PROVIDER"]?.trim()||(!hasSettings&&env.DEEPSEEK_API_KEY?.trim()?"deepseek":undefined);
  const key=env[prefix+"API_KEY"]?.trim()||(provider==="deepseek"?env.DEEPSEEK_API_KEY?.trim():undefined);
  const model=env[prefix+"MODEL"]?.trim()||(provider==="deepseek"?"deepseek-flash":undefined);
  if(!key||!model||!modelPattern.test(model)||key.length>4096||/[\u0000-\u0020\u007f-\uffff]/u.test(key))
    throw new Error("AI_PROVIDER_NOT_CONFIGURED");
  const endpoint=provider==="compatible"?env[prefix+"ENDPOINT"]:namedAiEndpoints.get(provider??"");
  if(!endpoint)throw new Error("AI_PROVIDER_NOT_CONFIGURED");
  const url=normalizeAiEndpoint(endpoint);
  if(onTarget){
    const safeField=(value:string)=>value.toLowerCase().includes(key.toLowerCase())||
      /(?:^|[/:.])sk-[a-z0-9._-]{10,}/iu.test(value)?null:value;
    const style=providerStyle(url);
    onTarget({provider:style==="custom"?"compatible":style,endpoint:safeField(url.href),model:safeField(model)});
  }
  requireAiEndpointPolicy(url,provider==="compatible"?env[prefix+"ALLOWED_HOST"]??"":url.hostname);
  return {key,model,url:url.href};
}

export function isAiProviderConfigured(purpose:AiPurpose):boolean{
  try{resolveAiProvider(purpose);return true;}
  catch{return false;}
}

const envelopeSchema=z.object({
  choices:z.array(z.object({
    message:z.unknown(),
    finish_reason:z.string().nullish()
  }).passthrough()).min(1)
}).passthrough();
const completionMessageSchema=z.object({content:z.string().max(8000).refine(content=>content.trim().length>0)});

function usageFromProvider(value: unknown): AiCompletionDiagnostics["usage"] {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const count = (entry: unknown) =>
    typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0 ? entry : null;
  const usage = {
    promptTokens: count(raw.prompt_tokens),
    completionTokens: count(raw.completion_tokens),
    totalTokens: count(raw.total_tokens)
  };
  return Object.values(usage).some((entry) => entry !== null) ? usage : null;
}

function requestParameters(style:ReturnType<typeof providerStyle>,model:string,maxTokens:number,
    disableThinking:boolean|undefined,verify:boolean|undefined){
  const thinkingDisabled={thinking:{type:"disabled"}};
  if(style==="openai"){
    const reasoningModel=/^(gpt-5|o[134])(?:[.-]|$)/u.test(model);
    return {max_completion_tokens:maxTokens,...(reasoningModel?{}:{temperature:0})};
  }
  if(style==="openrouter"){
    return {max_tokens:maxTokens,temperature:0,provider:{require_parameters:true,...(verify?{allow_fallbacks:false}:{})}};
  }
  if(style==="kimi"){
    const isK3=/^kimi-k3(?:[.-]|$)/u.test(model);
    const reasoning=isK3?{reasoning_effort:"low"}:
      /^kimi-k2\.[56](?:-|$)/u.test(model)?thinkingDisabled:{};
    return {max_completion_tokens:verify&&isK3?Math.max(maxTokens,256):maxTokens,...reasoning};
  }
  if(style==="qwen"&&/^qwen4-max(?:-|$)/u.test(model)){
    return {max_completion_tokens:verify?Math.max(maxTokens,256):maxTokens,temperature:0,enable_thinking:false};
  }
  const defaultParameters={temperature:0,max_tokens:maxTokens};
  if(style==="deepseek"&&(disableThinking||
      ["deepseek-flash","deepseek-v4-flash","deepseek-v4-flash-vision-exp"].includes(model))){
    return {...defaultParameters,...thinkingDisabled};
  }
  if(style==="glm"&&/^glm-5\.[34](?:-|$)/u.test(model))return {...defaultParameters,...thinkingDisabled};
  if(style==="qwen"&&/^(qwen-(plus|flash|max|turbo)|qwen3\.[56]-(plus|flash|max))(?:-|$)/u.test(model)){
    return {...defaultParameters,enable_thinking:false};
  }
  return defaultParameters;
}

async function readResponseText(response:Response,maxBytes:number):Promise<string>{
  const contentLength=response.headers.get("content-length");
  if(contentLength!==null&&Number(contentLength)>maxBytes){
    await response.body?.cancel().catch(()=>{});
    throw new Error("AI_RESPONSE_TOO_LARGE");
  }
  if(!response.body)throw new Error("AI_RESPONSE_INVALID");
  const reader=response.body.getReader();
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let output="",size=0,complete=false;
  try{
    while(true){
      const chunk=await reader.read();
      if(chunk.done){complete=true;break;}
      size+=chunk.value.byteLength;
      if(size>maxBytes)throw new Error("AI_RESPONSE_TOO_LARGE");
      output+=decoder.decode(chunk.value,{stream:true});
    }
    return output+decoder.decode();
  }finally{
    if(!complete)await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

const reportableProviderCodes=new Set([
  "InvalidApiKey","invalid_api_key","AccessDenied.Unpurchased","model_not_found","ModelNotFound",
  "Arrearage","AllocationQuota.FreeTierOnly","insufficient_quota","RateLimitExceeded","rate_limit_exceeded",
  "Throttling.RateQuota","InvalidParameter","invalid_request_error","1113"
]);

export class AiHttpError extends Error {
  constructor(code:string,public readonly status:number,public readonly providerCode:string|null){
    super(code);
  }
}

async function aiResponseError(response:Response,style:ReturnType<typeof providerStyle>):Promise<AiHttpError>{
  const status=response.status;
  let providerCode:string|null=null;
  if(response.headers.get("content-type")?.toLowerCase().includes("application/json")){
    try{
      const detail=JSON.parse(await readResponseText(response,2048));
      const rawCode=detail?.error?.code??detail?.code;
      const code=typeof rawCode==="string"||typeof rawCode==="number"?String(rawCode):"";
      if(reportableProviderCodes.has(code))providerCode=code;
    }catch{/* Use the status category and discard the private body. */}
  }else await response.body?.cancel().catch(()=>{});
  const quota=(style==="openai"&&providerCode==="insufficient_quota")||
    (style==="qwen"&&(providerCode==="Arrearage"||providerCode==="AllocationQuota.FreeTierOnly"||providerCode==="insufficient_quota"))||
    (style==="glm"&&providerCode==="1113");
  const code=status===402||quota?"AI_INSUFFICIENT_BALANCE":
    status===401?"AI_AUTHENTICATION_FAILED":status===403?"AI_PROVIDER_ACCESS_DENIED":
    status===407?"AI_PROXY_AUTHENTICATION_FAILED":status===429?"AI_RATE_LIMITED":
    status===404&&providerCode!=="model_not_found"&&providerCode!=="ModelNotFound"?"AI_ENDPOINT_OR_MODEL_UNAVAILABLE":
    [400,404,422].includes(status)?"AI_MODEL_UNAVAILABLE":"AI_UPSTREAM_FAILED";
  return new AiHttpError(code,status,providerCode);
}

/**
 * One bounded, non-streaming JSON completion. Only fixed provider names and
 * numeric diagnostics leave this gateway. Always release the body and timeout.
 */
export async function callAiJson(config:AiProviderConfig,args:{
  messages:readonly {role:"system"|"user";content:string}[];
  timeoutMs:number;maxTokens:number;maxResponseBytes:number;
  disableThinking?:boolean;
  verifyCompletion?:boolean;
  responseSchema?:{name:string;schema:Record<string,unknown>};
  signal?:AbortSignal;
  admission?:AiAdmission | undefined;
  beforeSend?: (() => Promise<void>) | undefined;
  onCompletion?:(diagnostics:AiCompletionDiagnostics)=>void;
  onHttpStatus?:(status:number)=>void;
}):Promise<unknown>{
  const started = performance.now();
  const controller = new AbortController();
  const abort = () => controller.abort(args.signal?.reason);
  const timeout = setTimeout(() => controller.abort(new DOMException("AI request timed out", "TimeoutError")), args.timeoutMs);
  timeout.unref();
  if (args.signal?.aborted) abort();
  else args.signal?.addEventListener("abort", abort, { once: true });
  let calls: 0 | 1 = 0;
  let usage: AiCompletionDiagnostics["usage"] = null;
  try {
    const url=normalizeAiEndpoint(config.url);
    requireAiEndpointPolicy(url,url.hostname);
    const style=providerStyle(url);
    await networkFor(url,style);
    if (controller.signal.aborted) throw new Error("AI_TIMEOUT");
    await args.beforeSend?.();
    if (controller.signal.aborted) throw new Error("AI_TIMEOUT");
    args.admission?.markSent(args.timeoutMs);
    calls = 1;
    const headers={"Authorization":"Bearer "+config.key,"Content-Type":"application/json"};
    const responseFormat=args.responseSchema&&style==="qwen"&&config.model==="qwen4-max"&&
      ["maas.qianwenaiapi.com","token-plan.maas.qianwenaiapi.com"].includes(url.hostname)
      ? {type:"json_schema",json_schema:{...args.responseSchema,strict:true}}
      : {type:"json_object"};
    const body=JSON.stringify({model:config.model,
      ...requestParameters(style,config.model,args.maxTokens,args.disableThinking,args.verifyCompletion),
      response_format:responseFormat,messages:args.messages});
    const response=await (style==="custom"?requestCustomAi(url,body,headers,controller.signal):fetch(url.href,{
      method:"POST",cache:"no-store",redirect:"error",signal:controller.signal,
      headers,body
    })).catch((error:unknown)=>{throw new Error(safeAiErrorCode(error)??"AI_CONNECTION_FAILED");});
    args.onHttpStatus?.(response.status);
    if(!response.ok)throw await aiResponseError(response,style);
    const output=await readResponseText(response,args.maxResponseBytes);
    let raw:unknown;
    try{raw=JSON.parse(output);}catch{throw new Error("AI_RESPONSE_INVALID_JSON");}
    const envelope=envelopeSchema.safeParse(raw);
    if(!envelope.success)throw new Error("AI_RESPONSE_INVALID");
    usage = usageFromProvider(envelope.data.usage);
    const choice=envelope.data.choices[0]!;
    if(choice.finish_reason==="length")throw new Error("AI_RESPONSE_TRUNCATED");
    if((args.verifyCompletion||choice.finish_reason!=null)&&choice.finish_reason!=="stop"){
      throw new Error("AI_RESPONSE_INCOMPLETE");
    }
    const message=completionMessageSchema.safeParse(choice.message);
    if(!message.success)throw new Error("AI_RESPONSE_CONTENT_INVALID");
    try{return JSON.parse(message.data.content);}
    catch{throw new Error("AI_RESPONSE_INVALID_JSON");}
  } finally {
    clearTimeout(timeout);
    args.signal?.removeEventListener("abort", abort);
    if (args.onCompletion) {
      const provider = config.url === namedAiEndpoints.get("openai") ? "openai" :
        config.url === namedAiEndpoints.get("openrouter") ? "openrouter" :
        config.url === namedAiEndpoints.get("deepseek") ? "deepseek" : "compatible";
      args.onCompletion({ provider, calls, usage, elapsedMs: Math.round(performance.now() - started) });
    }
  }
}

/** Natural language completion is independent of the structured mutation protocol. */
export async function callAiTextStream(config: AiProviderConfig, args: {
  messages: readonly { role: "system" | "user" | "assistant"; content: string }[];
  signal: AbortSignal;
  admission: AiAdmission;
  onText: (text: string) => void;
}) {
  const controller = new AbortController();
  const signal = AbortSignal.any([args.signal, controller.signal]);
  // The admission lease lasts 60s, including provider setup. Leave time for
  // DNS/DB setup and cancellation instead of requesting the entire lease.
  const timeoutMs = 45_000;
  const timeout = setTimeout(() => controller.abort(new Error("AI_TIMEOUT")), timeoutMs);
  timeout.unref();
  try {
    const url = normalizeAiEndpoint(config.url);
    requireAiEndpointPolicy(url, url.hostname);
    const style = providerStyle(url);
    await networkFor(url, style);
    args.admission.markSent(timeoutMs);
    const body = JSON.stringify({ model: config.model, ...requestParameters(style, config.model, 3200, true, false),
      stream: true, messages: args.messages });
    const headers = { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" };
    const response = await (style === "custom" ? requestCustomAi(url, body, headers, signal) : fetch(url, {
      method: "POST", headers, body, signal, redirect: "error", cache: "no-store"
    })).catch((error: unknown) => { throw new Error(safeAiErrorCode(error) ?? "AI_CONNECTION_FAILED"); });
    if (!response.ok) throw await aiResponseError(response, style);
    return await readAiTextStream(response, args.onText);
  } finally { clearTimeout(timeout); }
}

/** Keep stream completion semantics identical to the structured gateway. */
export async function readAiTextStream(response: Response, onText: (text: string) => void) {
    if (!response.body) throw new Error("AI_RESPONSE_INVALID");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "", output = "", bytes = 0, finished = false, ended = false;
    function readLine(line: string) {
      if (!line.startsWith("data:")) return;
      const data = line.slice(5).trim();
      if (!data) return;
      if (data === "[DONE]") { ended = true; return; }
      let value: { choices?: { delta?: { content?: string }; finish_reason?: string | null }[] };
      try { value = JSON.parse(data); } catch { throw new Error("AI_RESPONSE_INVALID"); }
      const choice = value.choices?.[0];
      if (choice?.finish_reason === "length") throw new Error("AI_RESPONSE_TRUNCATED");
      if (choice?.finish_reason != null && choice.finish_reason !== "stop") throw new Error("AI_RESPONSE_INCOMPLETE");
      if (choice?.finish_reason === "stop") finished = true;
      const text = choice?.delta?.content;
      if (typeof text === "string" && text) { output += text; onText(text); }
    }
    try {
      while (!ended) {
        const chunk = await reader.read();
        if (chunk.done) {
          buffer += decoder.decode();
          if (buffer.trim()) readLine(buffer);
          break;
        }
        bytes += chunk.value.byteLength;
        if (bytes > 500_000) throw new Error("AI_RESPONSE_TOO_LARGE");
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) { readLine(line); if (ended) break; }
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (!finished) throw new Error("AI_RESPONSE_INCOMPLETE");
    if (!output.trim()) throw new Error("AI_RESPONSE_CONTENT_INVALID");
    return output;
}
