import {isIP} from "node:net";
import {z} from "zod";
import {configureAiNetwork,safeAiErrorCode} from "./ai-network";
import type {AiCompletionDiagnostics} from "./ai-completion-contract";

/**
 * The server owns AI credentials and egress policy. Neither a client request nor
 * an LLM response may choose the destination. This module has no Next.js/Prisma
 * dependencies so the same backend can serve WeChat and future native clients.
 */
export type AiPurpose="assistant"|"habit";
export type AiProviderConfig={key:string;model:string;url:string};
export type AiAdmission = { markSent(timeoutMs: number): void };
type Environment=Record<string,string|undefined>;
const endpoints:Record<string,string>={
  openai:"https://api.openai.com/v1/chat/completions",
  openrouter:"https://openrouter.ai/api/v1/chat/completions",
  deepseek:"https://api.deepseek.com/chat/completions"
};
const modelPattern=/^[a-zA-Z0-9._:/-]{1,100}$/;
const completionPath=/^\/(?:[a-zA-Z0-9_-]+\/)*chat\/completions$/;
const providerFields=["PROVIDER","API_KEY","MODEL","ENDPOINT","ALLOWED_HOST"] as const;

/** Custom OpenAI-compatible endpoints are an explicit server-admin opt-in. */
export function validateCompatibleEndpoint(raw:string,allowedHost:string):string{
  let url:URL;
  try{url=new URL(raw);}catch{throw new Error("AI_PROVIDER_NOT_CONFIGURED");}
  const host=url.hostname.toLowerCase();
  if(url.protocol!=="https:"||url.port||url.username||url.password||
     url.search||url.hash||!host.includes(".")||isIP(host)!==0||
     host==="localhost"||host.endsWith(".localhost")||
     host.endsWith(".local")||host.endsWith(".internal")||
     host.endsWith(".test")||!/^([a-z0-9-]+\.)+[a-z0-9-]+$/.test(host)||
     host!==allowedHost.trim().toLowerCase()||
     url.pathname.length>198||!completionPath.test(url.pathname)){
    throw new Error("AI_PROVIDER_NOT_CONFIGURED");
  }
  return url.href;
}
export function resolveAiProvider(purpose:AiPurpose,env:Environment=process.env):AiProviderConfig{
  // Resolve a complete configuration together. Inheriting individual fields
  // could send a habit provider's key to a different assistant provider.
  const hasSettings=(prefix:string)=>providerFields.some(field=>Boolean(env[prefix+field]?.trim()));
  const prefix=purpose==="assistant"&&hasSettings("AI_ASSISTANT_")?"AI_ASSISTANT_":"AI_HABIT_";
  const provider=env[prefix+"PROVIDER"]?.trim()||(!hasSettings(prefix)&&env.DEEPSEEK_API_KEY?.trim()?"deepseek":undefined);
  const key=env[prefix+"API_KEY"]?.trim()||(provider==="deepseek"?env.DEEPSEEK_API_KEY?.trim():undefined);
  const model=env[prefix+"MODEL"]?.trim()||(provider==="deepseek"?"deepseek-flash":undefined);
  if(!key||!model||!modelPattern.test(model)||key.length>4096||/[\r\n]/u.test(key))
    throw new Error("AI_PROVIDER_NOT_CONFIGURED");
  let url=provider&&Object.hasOwn(endpoints,provider)?endpoints[provider]:undefined;
  if(provider==="compatible"){
    const endpoint=env[prefix+"ENDPOINT"];
    const host=env[prefix+"ALLOWED_HOST"];
    if(!endpoint||!host)throw new Error("AI_PROVIDER_NOT_CONFIGURED");
    url=validateCompatibleEndpoint(endpoint,host);
  }
  if(!url)throw new Error("AI_PROVIDER_NOT_CONFIGURED");
  return {key,model,url};
}

export function isAiProviderConfigured(purpose:AiPurpose):boolean{
  try{resolveAiProvider(purpose);return true;}
  catch{return false;}
}

const envelopeSchema=z.object({
  choices:z.array(z.object({
    message:z.object({content:z.string().max(8000)}).passthrough(),
    finish_reason:z.string().nullish()
  }).passthrough()).min(1)
}).passthrough();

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

/**
 * One bounded, non-streaming JSON completion. Only fixed provider names and
 * numeric diagnostics leave this gateway. Always release the body and timeout.
 */
export async function callAiJson(config:AiProviderConfig,args:{
  messages:readonly {role:"system"|"user";content:string}[];
  timeoutMs:number;maxTokens:number;maxResponseBytes:number;
  disableThinking?:boolean;
  signal?:AbortSignal;
  admission?:AiAdmission | undefined;
  beforeSend?: (() => Promise<void>) | undefined;
  onCompletion?:(diagnostics:AiCompletionDiagnostics)=>void;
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
    await configureAiNetwork();
    if (controller.signal.aborted) throw new Error("AI_TIMEOUT");
    const isDeepSeekFlash=config.url===endpoints.deepseek &&
      ["deepseek-flash","deepseek-v4-flash","deepseek-v4-flash-vision-exp"].includes(config.model);
    await args.beforeSend?.();
    if (controller.signal.aborted) throw new Error("AI_TIMEOUT");
    args.admission?.markSent(args.timeoutMs);
    calls = 1;
    const response=await fetch(config.url,{
      method:"POST",cache:"no-store",redirect:"error",signal:controller.signal,
      headers:{"Authorization":"Bearer "+config.key,"Content-Type":"application/json"},
      body:JSON.stringify({model:config.model,temperature:0,max_tokens:args.maxTokens,
        ...(args.disableThinking||isDeepSeekFlash?{thinking:{type:"disabled"}}:{}),
        response_format:{type:"json_object"},messages:args.messages})
    }).catch((error:unknown)=>{throw new Error(safeAiErrorCode(error)??"AI_CONNECTION_FAILED");});
    const contentLength = response.headers.get("content-length");
    const tooLarge = contentLength !== null && Number(contentLength) > args.maxResponseBytes;
    if (!response.ok || tooLarge) {
      await response.body?.cancel().catch(() => {});
      if (response.ok) throw new Error("AI_RESPONSE_TOO_LARGE");
      const code=response.status===401||response.status===403?"AI_AUTHENTICATION_FAILED":
        response.status===402?"AI_INSUFFICIENT_BALANCE":response.status===429?"AI_RATE_LIMITED":
        [400,404,422].includes(response.status)?"AI_MODEL_UNAVAILABLE":"AI_UPSTREAM_FAILED";
      throw new Error(code);
    }
    if(!response.body)throw new Error("AI_RESPONSE_INVALID");
    const reader=response.body.getReader();
    const decoder=new TextDecoder("utf-8",{fatal:true});
    let output="",size=0,complete=false;
    try {
      while (true) {
        const chunk=await reader.read();
        if (chunk.done) {
          complete = true;
          break;
        }
        size += chunk.value.byteLength;
        if (size > args.maxResponseBytes) throw new Error("AI_RESPONSE_TOO_LARGE");
        output += decoder.decode(chunk.value,{stream:true});
      }
      output += decoder.decode();
    } finally {
      if (!complete) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    let raw:unknown;
    try{raw=JSON.parse(output);}catch{throw new Error("AI_RESPONSE_INVALID_JSON");}
    const envelope=envelopeSchema.safeParse(raw);
    if(!envelope.success)throw new Error("AI_RESPONSE_INVALID");
    usage = usageFromProvider(envelope.data.usage);
    const choice=envelope.data.choices[0]!;
    if(choice.finish_reason!=null&&choice.finish_reason!=="stop")throw new Error("AI_RESPONSE_INCOMPLETE");
    try{return JSON.parse(choice.message.content);}
    catch{throw new Error("AI_RESPONSE_INVALID_JSON");}
  } finally {
    clearTimeout(timeout);
    args.signal?.removeEventListener("abort", abort);
    if (args.onCompletion) {
      const provider = config.url === endpoints.openai ? "openai" :
        config.url === endpoints.openrouter ? "openrouter" :
        config.url === endpoints.deepseek ? "deepseek" : "compatible";
      args.onCompletion({ provider, calls, usage, elapsedMs: Math.round(performance.now() - started) });
    }
  }
}
