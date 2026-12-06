import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {aiProviderOptedIn,callAiJson,resolveAiProvider,validateCompatibleEndpoint} from "../src/server/ai-gateway";
import {inspectHabitNote,judgeHabitNote} from "../src/server/habit-ai";
import {verifyAiConnection} from "../src/server/setup-ai-diagnostic";

const env={
  AI_HABIT_PROVIDER:"openai",
  AI_HABIT_API_KEY:"secret",
  AI_HABIT_MODEL:"gpt-test"
};
test("fixed providers and assistant fallback preserve deployed configuration",()=>{
  assert.equal(resolveAiProvider("habit",env).url,"https://api.openai.com/v1/chat/completions");
  assert.equal(resolveAiProvider("assistant",env).model,"gpt-test");
  assert.equal(resolveAiProvider("assistant",{...env,AI_ASSISTANT_PROVIDER:"openrouter",
    AI_ASSISTANT_API_KEY:"other",AI_ASSISTANT_MODEL:"model-1"}).url,
    "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(resolveAiProvider("assistant",{...env,AI_ASSISTANT_PROVIDER:"deepseek",
    AI_ASSISTANT_API_KEY:"test-only",AI_ASSISTANT_MODEL:"model-1"}).url,
    "https://api.deepseek.com/chat/completions");
  assert.throws(()=>resolveAiProvider("habit",{...env,AI_HABIT_MODEL:"invalid model"}));
  assert.throws(()=>resolveAiProvider("habit",{...env,AI_HABIT_PROVIDER:"unknown"}));
});
test("a DeepSeek key defaults to Flash without crossing explicit provider credentials",()=>{
  const deepseek={DEEPSEEK_API_KEY:"fixture-deepseek"};
  for(const purpose of ["assistant","habit"] as const){
    assert.deepEqual(resolveAiProvider(purpose,deepseek),{
      url:"https://api.deepseek.com/chat/completions",key:"fixture-deepseek",model:"deepseek-flash"
    });
  }
  assert.equal(resolveAiProvider("assistant",{...env,...deepseek}).key,"secret");
  assert.throws(()=>resolveAiProvider("assistant",{...env,...deepseek,
    AI_ASSISTANT_PROVIDER:"openrouter",AI_ASSISTANT_MODEL:"example"}),/AI_PROVIDER_NOT_CONFIGURED/);
  assert.throws(()=>resolveAiProvider("assistant",{...env,AI_ASSISTANT_PROVIDER:"__proto__",
    AI_ASSISTANT_API_KEY:"fixture-only",AI_ASSISTANT_MODEL:"example"}),/AI_PROVIDER_NOT_CONFIGURED/);
  const disabled={...env,...deepseek,AI_ASSISTANT_PROVIDER:"disabled",AI_HABIT_PROVIDER:"disabled"};
  for(const purpose of ["assistant","habit"] as const){
    assert.equal(aiProviderOptedIn(purpose,disabled),false);
    assert.throws(()=>resolveAiProvider(purpose,disabled),/^Error: AI_PROVIDER_NOT_CONFIGURED$/);
  }
});
test("custom OpenAI-compatible endpoint is server-allowlisted, HTTPS and public",()=>{
  const good="https://llm.example.com/v1/chat/completions";
  assert.equal(validateCompatibleEndpoint(good,"llm.example.com"),good);
  assert.equal(validateCompatibleEndpoint("https://llm.example.com/chat/completions","llm.example.com"),
    "https://llm.example.com/chat/completions");
  assert.equal(resolveAiProvider("assistant",{
    AI_ASSISTANT_PROVIDER:"compatible",AI_ASSISTANT_API_KEY:"secret",
    AI_ASSISTANT_MODEL:"qwen/test-1",AI_ASSISTANT_ENDPOINT:good,
    AI_ASSISTANT_ALLOWED_HOST:"llm.example.com"
  }).url,good);
  for(const endpoint of [
    "http://llm.example.com/v1/chat/completions",
    "https://localhost/v1/chat/completions",
    "https://127.0.0.1/v1/chat/completions",
    "https://[::1]/v1/chat/completions",
    "https://metadata.internal/v1/chat/completions",
    "https://llm.example.com:8443/v1/chat/completions",
    "https://user:pass@llm.example.com/v1/chat/completions",
    "https://llm.example.com/v1/chat/completions?token=x",
    "https://llm.example.com/v1/other",
    "https://llm.example.com//chat/completions",
    "https://llm.example.com.evil.net/v1/chat/completions"
  ]){
    assert.throws(()=>validateCompatibleEndpoint(endpoint,"llm.example.com"),endpoint);
  }
  assert.throws(()=>resolveAiProvider("habit",{...env,AI_HABIT_PROVIDER:"compatible",
    AI_HABIT_ENDPOINT:good}),"allowlist must be explicitly configured");
});
test("bounded AI gateway parses JSON, denies redirects and oversized replies",async()=>{
  const original=globalThis.fetch;
  const calls:RequestInit[]=[];
  const payload={choices:[{message:{content:JSON.stringify({answer:"ok"})}}]};
  try{
    globalThis.fetch=async (_url,init)=>{
      calls.push(init??{});
      return new Response(JSON.stringify(payload),{status:200,
        headers:{"content-type":"application/json"}});
    };
    const cfg=resolveAiProvider("habit",env);
    const messages=[{role:"user" as const,content:"hello"}];
    assert.deepEqual(await callAiJson(cfg,{messages,timeoutMs:1000,maxTokens:50,
      maxResponseBytes:1000}),{answer:"ok"});
    assert.equal(calls[0]?.redirect,"error");
    assert.equal((calls[0]?.headers as Record<string,string>).Authorization,"Bearer secret");
    assert.equal(JSON.parse(String(calls[0]?.body)).messages[0].content,"hello");
    assert.equal(JSON.parse(String(calls[0]?.body)).thinking,undefined);
    await callAiJson(resolveAiProvider("habit",{DEEPSEEK_API_KEY:"fixture-deepseek"}),{
      messages,timeoutMs:1000,maxTokens:50,maxResponseBytes:1000
    });
    assert.deepEqual(JSON.parse(String(calls[1]?.body)).thinking,{type:"disabled"});
    globalThis.fetch=async()=>new Response("x".repeat(120),{status:200});
    await assert.rejects(()=>callAiJson(cfg,{messages,timeoutMs:1000,maxTokens:50,
      maxResponseBytes:100}),/AI_RESPONSE_TOO_LARGE/);
    globalThis.fetch=async()=>new Response("x",{status:200,
      headers:{"content-length":"999999"}});
    await assert.rejects(()=>callAiJson(cfg,{messages,timeoutMs:1000,maxTokens:50,
      maxResponseBytes:100}),/AI_RESPONSE_TOO_LARGE/);
    globalThis.fetch=async()=>new Response("not json",{status:200});
    await assert.rejects(()=>callAiJson(cfg,{messages,timeoutMs:1000,maxTokens:50,
      maxResponseBytes:100}),/AI_RESPONSE_INVALID_JSON/);
    globalThis.fetch=async()=>Response.json({choices:[{...payload.choices[0],finish_reason:"length"}]});
    await assert.rejects(()=>callAiJson(cfg,{messages,timeoutMs:1000,maxTokens:50,
      maxResponseBytes:1000}),/AI_RESPONSE_INCOMPLETE/);
    globalThis.fetch=async()=>new Response("",{status:302,headers:{location:"https://evil.test"}});
    await assert.rejects(()=>callAiJson(cfg,{messages,timeoutMs:1000,maxTokens:50,
      maxResponseBytes:100}),/AI_UPSTREAM_FAILED/);
  }finally{globalThis.fetch=original;}
});
test("habit note stays evidence-only through the common gateway",async()=>{
  const originalFetch=globalThis.fetch;
  const originalEnv={provider:process.env.AI_HABIT_PROVIDER,
    key:process.env.AI_HABIT_API_KEY,model:process.env.AI_HABIT_MODEL};
  try{
    process.env.AI_HABIT_PROVIDER="openai";
    process.env.AI_HABIT_API_KEY="secret";
    process.env.AI_HABIT_MODEL="model-v1";
    globalThis.fetch=async()=>new Response(JSON.stringify({choices:[{message:{
      content:JSON.stringify({initiationLevel:4,confidence:0.9,quote:"自然而然打开了笔记"})
    }}]}),{status:200});
    const coded=await judgeHabitNote("看到电脑就自然而然打开了笔记");
    assert.equal(coded.level,4);
    assert.equal(coded.modelId,"model-v1");
    assert.equal(coded.promptVersion,"habit-note-coding-v2");

    const incorrectProposal={initiationLevel:4,confidence:0.95,quote:"很自然地开始阅读"};
    globalThis.fetch=async()=>Response.json({choices:[{message:{content:JSON.stringify(incorrectProposal)}}]});
    const diagnostic=await inspectHabitNote("看到书就很自然地开始阅读。");
    assert.deepEqual(diagnostic.proposal,incorrectProposal);
    assert.equal(diagnostic.annotation.level,null);
    assert.equal((await judgeHabitNote("看到书就很自然地开始阅读。")).level,null);
  }finally{
    globalThis.fetch=originalFetch;
    for(const [name,value] of Object.entries({
      AI_HABIT_PROVIDER:originalEnv.provider,
      AI_HABIT_API_KEY:originalEnv.key,AI_HABIT_MODEL:originalEnv.model
    })){
      if(value===undefined)delete process.env[name];else process.env[name]=value;
    }
  }
});

test("AI failures distinguish credentials, balance, model, throttling and network restrictions",async()=>{
  const original=globalThis.fetch;
  const cfg=resolveAiProvider("habit",env);
  const args={messages:[{role:"user" as const,content:"Test"}],timeoutMs:1000,maxTokens:32,maxResponseBytes:1000};
  try{
    for(const [status,code] of [
      [401,"AI_AUTHENTICATION_FAILED"],[402,"AI_INSUFFICIENT_BALANCE"],
      [429,"AI_RATE_LIMITED"],[422,"AI_MODEL_UNAVAILABLE"],[503,"AI_UPSTREAM_FAILED"]] as const){
      globalThis.fetch=async()=>new Response("private upstream error",{status});
      await assert.rejects(()=>callAiJson(cfg,args),new RegExp("^Error: "+code+"$"));
    }
    globalThis.fetch=async()=>{throw new TypeError("fetch failed",{cause:Object.assign(new Error("hidden details"),{code:"EACCES"})});};
    await assert.rejects(()=>callAiJson(cfg,args),/^Error: AI_NETWORK_BLOCKED$/);
  }finally{globalThis.fetch=original;}
});

test("diagnostic validates one synthetic, admitted request per selected provider",async(t)=>{
  const presets=[
    ["deepseek","deepseek-flash","https://api.deepseek.com/chat/completions",{thinking:{type:"disabled"}}],
    ["compatible","qwen-plus","https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",{enable_thinking:false}],
    ["compatible","qwen-plus","https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",{enable_thinking:false}],
    ["compatible","glm-5.3-flash","https://open.bigmodel.cn/api/paas/v4/chat/completions",{thinking:{type:"disabled"}}],
    ["compatible","kimi-k3","https://api.moonshot.cn/v1/chat/completions",{reasoning_effort:"low",max_completion_tokens:256}],
    ["openai","gpt-4.1-mini","https://api.openai.com/v1/chat/completions",{max_completion_tokens:96}],
    ["openrouter","openai/gpt-4.1-mini","https://openrouter.ai/api/v1/chat/completions",
      {provider:{require_parameters:true,allow_fallbacks:false}}]
  ] as const;
  for(const [provider,model,url,parameters] of presets){
    let admitted=0;
    const key="chosen-fixture-"+model;
    const completion=t.mock.method(globalThis,"fetch",async(_url,init)=>{
      assert.equal(String(_url),url);
      assert.equal(new Headers(init?.headers).get("Authorization"),"Bearer "+key);
      assert.equal(init?.redirect,"error");
      const body=JSON.parse(String(init?.body));
      assert.equal(body.model,model);
      assert.deepEqual(body.response_format,{type:"json_object"});
      assert.deepEqual(body.messages.map((entry:{role:string})=>entry.role),["system","user"]);
      assert.equal(body.messages[1].content,"Connection test.");
      assert.deepEqual(Object.fromEntries(Object.keys(parameters).map(name=>[name,body[name]])),parameters);
      if(!Object.hasOwn(parameters,"thinking"))assert.equal(body.thinking,undefined);
      if(provider==="compatible"&&model==="kimi-k3")assert.equal(body.temperature,undefined);
      return Response.json({choices:[{finish_reason:"stop",message:{content:'{"ok":true}'}}]});
    });
    try{
      const config=resolveAiProvider("assistant",{
        DEEPSEEK_API_KEY:"prior-legacy-key",AI_HABIT_API_KEY:"separate-habit-key",
        AI_ASSISTANT_PROVIDER:provider,AI_ASSISTANT_MODEL:model,AI_ASSISTANT_API_KEY:key,
        AI_ASSISTANT_ENDPOINT:url,AI_ASSISTANT_ALLOWED_HOST:new URL(url).hostname
      });
      await verifyAiConnection(config,{markSent(timeout){assert.equal(timeout,20_000);admitted++;}});
      assert.equal(admitted,1);
      assert.equal(completion.mock.callCount(),1);
    }finally{completion.mock.restore();}
  }
});

test("HTTP success does not verify unfinished or invalid synthetic replies",async(t)=>{
  const config=resolveAiProvider("habit",env);
  for(const [finish_reason,content,code] of [
    [undefined,'{"ok":true}',"AI_RESPONSE_INCOMPLETE"],
    ["length",'{"ok":true}',"AI_RESPONSE_INCOMPLETE"],
    ["stop","malformed upstream content","AI_RESPONSE_INVALID_JSON"],
    ["stop",'{"ok":true,"extra":"synthetic"}',"AI_RESPONSE_INVALID"]
  ] as const){
    const completion=t.mock.method(globalThis,"fetch",async()=>
      Response.json({choices:[{finish_reason,message:{content}}]}));
    try{
      await assert.rejects(()=>verifyAiConnection(config,{markSent(){}}),new RegExp("^Error: "+code+"$"));
      assert.equal(completion.mock.callCount(),1);
    }finally{completion.mock.restore();}
  }
});

test("provider-specific quota responses map to a fixed diagnostic",async(t)=>{
  for(const [provider,url,status,code] of [
    ["openai","https://api.openai.com/v1/chat/completions",429,"insufficient_quota"],
    ["compatible","https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",403,"Arrearage"],
    ["compatible","https://open.bigmodel.cn/api/paas/v4/chat/completions",429,"1113"]
  ] as const){
    const config=resolveAiProvider("habit",{
      AI_HABIT_PROVIDER:provider,AI_HABIT_API_KEY:"only-for-tests",AI_HABIT_MODEL:"fixture",
      AI_HABIT_ENDPOINT:url,AI_HABIT_ALLOWED_HOST:new URL(url).hostname
    });
    const completion=t.mock.method(globalThis,"fetch",async()=>
      Response.json({error:{code,message:"Private upstream content"}},{status}));
    try{
      await assert.rejects(()=>verifyAiConnection(config,{markSent(){}}),/^Error: AI_INSUFFICIENT_BALANCE$/);
    }finally{completion.mock.restore();}
  }
});

test("diagnostic CLI confines the staged key to stdin and redacts results",()=>{
  const stagedKey="synthetic-fixture-key-not-a-credential";
  const source="globalThis.fetch=()=>{ throw new Error('UNEXPECTED_NETWORK'); };";
  const script=fileURLToPath(new URL("../scripts/check-ai.ts",import.meta.url));
  const run=(flags:string[],config:object|null)=>{
    const processEnvironment={
      ...process.env,DATABASE_URL:"",DIRECT_URL:"",
      AI_ASSISTANT_PROVIDER:"disabled",
      HTTPS_PROXY:"",https_proxy:"",STEPMARK_USE_SYSTEM_PROXY:"0"
    };
    const child=spawnSync(process.execPath,["--import","tsx",
      "--import","data:text/javascript,"+encodeURIComponent(source),script,...flags,"--stdin"],{
      input:JSON.stringify({purpose:"assistant",config}),encoding:"utf8",env:processEnvironment,timeout:12_000
    });
    assert.equal(child.error,undefined);
    assert.equal(child.stderr,"");
    assert.equal(child.stdout.includes(stagedKey),false);
    return {exit:child.status,reply:JSON.parse(child.stdout)};
  };
  const config={provider:"openai",model:"gpt-4.1-mini",key:stagedKey};
  assert.deepEqual(run(["--status"],config),{exit:0,reply:{version:1,
    status:"configured_unverified",code:"AI_CONFIGURED_UNVERIFIED",network:"direct",elapsedMs:null}});
  assert.deepEqual(run(["--status"],{provider:"disabled"}),{exit:0,reply:{version:1,
    status:"not_configured",code:"AI_NOT_CONFIGURED",network:null,elapsedMs:null}});
  assert.deepEqual(run(["--status"],null),{exit:0,reply:{version:1,
    status:"not_configured",code:"AI_NOT_CONFIGURED",network:null,elapsedMs:null}});
  const absentDatabase=run(["--test"],config);
  assert.equal(absentDatabase.exit,1);
  assert.equal(absentDatabase.reply.code,"AI_DIAGNOSTIC_NEEDS_DATABASE");
  const invalid=run(["--status"],{...config,provider:"compatible",endpoint:"https://localhost/v1/chat/completions",allowedHost:"localhost"});
  assert.equal(invalid.exit,1);
  assert.equal(invalid.reply.code,"AI_PROVIDER_NOT_CONFIGURED");
});
