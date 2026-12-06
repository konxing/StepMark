import type {AiAdmission,AiProviderConfig} from "./ai-gateway";
import {callAiJson} from "./ai-gateway";

/** One synthetic completion with the same wire contract as the Web and Worker. */
export async function verifyAiConnection(config:AiProviderConfig,admission:AiAdmission,
    onHttpStatus?: (status:number)=>void):Promise<void>{
  const reply=await callAiJson(config,{
    admission,
    messages:[
      {role:"system",content:'Return one JSON object with exactly one field named "ok", set to the boolean true. Do not include Markdown or other fields.'},
      {role:"user",content:'Return this JSON object: {"ok":true}'}
    ],
    timeoutMs:20_000,maxTokens:96,maxResponseBytes:4096,disableThinking:true,verifyCompletion:true,
    ...(onHttpStatus?{onHttpStatus}:{})
  });
  if(reply===null||typeof reply!=="object"||Array.isArray(reply)||
    Object.keys(reply).length!==1||!("ok" in reply)||reply.ok!==true){
    throw new Error("AI_RESPONSE_UNEXPECTED_JSON");
  }
}
