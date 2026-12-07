import {z} from "zod";
import type {AiAdmission,AiProviderConfig} from "./ai-gateway";
import {callAiJson} from "./ai-gateway";

const connectionSchema=z.strictObject({ok:z.literal(true)});
const responseSchema={name:"stepmark_connection",schema:z.toJSONSchema(connectionSchema,{target:"draft-7"})};

/** One synthetic completion through the shared Chat Completions gateway. */
export async function verifyAiConnection(config:AiProviderConfig,admission:AiAdmission,
    onHttpStatus?: (status:number)=>void):Promise<void>{
  const reply=await callAiJson(config,{
    admission,
    messages:[
      {role:"system",content:'Return one JSON object with exactly one field named "ok", set to the boolean true. Do not include Markdown or other fields.'},
      {role:"user",content:'Return this JSON object: {"ok":true}'}
    ],
    timeoutMs:20_000,maxTokens:96,maxResponseBytes:4096,disableThinking:true,verifyCompletion:true,responseSchema,
    ...(onHttpStatus?{onHttpStatus}:{})
  });
  if(!connectionSchema.safeParse(reply).success){
    throw new Error("AI_RESPONSE_UNEXPECTED_JSON");
  }
}
