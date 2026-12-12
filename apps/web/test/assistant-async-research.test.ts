import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { upsertChatMessage, type ChatMessage } from "../src/app/dashboard/assistant-message-state";

// Execute the component's actual async receipt/poll functions without mounting
// a browser or issuing AI/DB requests. AST selection survives formatting edits.
const source = ts.createSourceFile("chat.tsx",readFileSync(new URL("../src/app/dashboard/assistant-chat-panel.tsx",import.meta.url),"utf8"),
  ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
const names = new Set(["watchAnalysis","watchResearchDecision","stopResearchPolling","validResearchDecision","hasActiveResearch",
  "attachReceipt","attachResearch","loadAvailability"]);
const functions:string[]=[];
function visit(node:ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text)) functions.push(node.getText(source));
  ts.forEachChild(node,visit);
}
visit(source);
assert.equal(functions.length,names.size);
const script=ts.transpileModule(`${functions.join("\n")}\n;({watchAnalysis,watchResearchDecision,loadAvailability})`,{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}
}).outputText;

test("a dashboard may only restore the account that rendered the page", async () => {
  for (const account of ["account-1", "account-2"]) {
    const preferenceReads: string[] = [], requests: string[] = [];
    const owner = { current: null };
    let availability = "", restored: string | null = null;
    const { loadAvailability } = vm.runInNewContext(script, {
      pageUserId: "account-1", owner, controller: new AbortController(), assistantEndpoint: "/api/v1/assistant",
      researchGrantAt: { current: undefined }, defaultPreferences: {}, setPreferences() {},
      readPreferences(id: string) { preferenceReads.push(id); return {}; },
      setConsentUser(id: string | null) { restored = id; },
      setAvailability(state: string) { availability = state; },
      fetch: async (url: string) => {
        requests.push(url);
        return { ok: true, json: async () => ({ userId: account, configured: true }) };
      }
    });
    await loadAvailability();
    const matches = account === "account-1";
    assert.deepEqual(preferenceReads, matches ? ["account-1"] : []);
    assert.equal(requests.length, matches ? 2 : 1);
    assert.equal(availability, matches ? "ready" : "accountChanged");
    assert.equal(owner.current, matches ? account : null);
    assert.equal(restored, matches ? account : null);
  }
});

const decision = (status:string) => ({decisionId:"decision-1",outcomes:[{
  status:"queued",jobStatus:status,kind:"request_research",capabilityRef:"learning",targetRef:"habit-1"
}]});

function harness(initial:ReturnType<typeof decision>,allowed=true) {
  const stored = new Map<string,string>();
  const shown:unknown[]=[];
  const calls:string[]=[];
  const owner={current:"account-1"};
  const researchAllowed={current:allowed};
  const notices:string[]=[];
  let messages:(ChatMessage & {receipt?:{decision?:ReturnType<typeof decision>}})[]=[{
    id:"foreground-request:assistant",turnId:"foreground-request",role:"assistant",text:"已收到。"
  }];
  let analysisRead=true;
  const context={
    owner,researchAllowed,analysisPolls:{current:new Set<string>()},researchPoll:{current:null},
    analysisParents:{current:new Map([1,2,3,4].map(index=>[`analysis-request-${index}`,"foreground-request"]))},
    upsertChatMessage,
    assistantEndpoint:"/api/v1/assistant",AbortController,
    setTimeout:(callback:()=>void)=>{callback();return 0;},
    waitForResearchPoll:async()=>{},
    sessionStorage:{setItem:(key:string,value:string)=>stored.set(key,value)},
    researchRequestKey:(value:string)=>`stepmark-assistant-research-request:${value}`,
    setResearchDecision:(value:unknown)=>shown.push(value),
    setMessages:(next:typeof messages|((current:typeof messages)=>typeof messages))=>{
      messages=typeof next === "function" ? next(messages) : next;
    },
    window:{dispatchEvent(){}},Event:class {},onChanged:async()=>{},
    setNotice:(text:string)=>notices.push(text),
    fetch:async (url:string)=>{
      calls.push(url);
      if(analysisRead){analysisRead=false;return{ok:true,json:async()=>({userId:"account-1",receiptState:"committed",
        receipt:{reply:"已处理",change:null,progress:null,decision:initial}})};}
      return{ok:true,json:async()=>({userId:"account-1",decision:decision("DONE")})};
    }
  };
  const api=vm.runInNewContext(script,context) as {watchAnalysis:(id:string,owner:string)=>Promise<void>;
    watchResearchDecision:(id:string,value:unknown,owner:string)=>Promise<void>};
  return{...api,stored,shown,calls,owner,researchAllowed,notices,get messages(){return messages;}};
}

test("a queued analysis research receipt persists its own ID and polls through DONE",async()=>{
  const run=harness(decision("PENDING"));
  await run.watchAnalysis("analysis-request-1","account-1");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(run.stored.get("stepmark-assistant-research-request:account-1"),"analysis-request-1");
  assert.equal((run.shown.at(-1) as ReturnType<typeof decision>).outcomes[0]!.jobStatus,"DONE");
  assert.ok(run.calls.every(url=>url.includes("requestId=analysis-request-1")));
  assert.equal(run.calls.length,2);
  assert.equal(run.notices.length,0);
  const attached=run.messages.filter(item=>item.id==="analysis-request-1:receipt");
  assert.equal(attached.length,1,"polling updates the same attached receipt");
  assert.equal(attached[0]!.turnId,"foreground-request");
  assert.equal(attached[0]!.receipt?.decision?.outcomes[0]!.jobStatus,"DONE");
  assert.equal(run.messages[0]!.text,"已收到。","the foreground answer remains intact");
});

test("already completed research is displayed and restored without starting another poll",async()=>{
  const run=harness(decision("DONE"));
  await run.watchAnalysis("analysis-request-2","account-1");
  assert.equal(run.shown.length,1);
  assert.equal(run.calls.length,1);
  const restored=harness(decision("DONE"));
  await restored.watchResearchDecision(run.stored.get("stepmark-assistant-research-request:account-1")!,decision("DONE"),"account-1");
  assert.equal(restored.shown.length,1);
  assert.equal(restored.calls.length,0);
});

test("disabled research and switched owners cannot persist or display a research receipt",async()=>{
  const disabled=harness(decision("PENDING"),false);
  await disabled.watchAnalysis("analysis-request-3","account-1");
  assert.equal(disabled.stored.size,0);
  assert.equal(disabled.shown.length,0);
  const switched=harness(decision("PENDING"));
  switched.owner.current="account-2";
  await switched.watchAnalysis("analysis-request-4","account-1");
  assert.equal(switched.stored.size,0);
  assert.equal(switched.shown.length,0);
});
