import assert from "node:assert/strict";
import {spawn, spawnSync} from "node:child_process";
import {createHash,randomBytes,randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath,pathToFileURL} from "node:url";
import {basename, isAbsolute, resolve, join} from "node:path";
import {mkdirSync, realpathSync, writeFileSync} from "node:fs";
import {release} from "node:os";
import {test} from "node:test";
import pg from "pg";
import {assertReaped,ownedTreeState,resourceSample} from "./test-fixtures/owned-process-observability.mjs";
import {verifyWebAssistantInEdge} from "./test-fixtures/edge-assistant-journey.mjs";

const root=process.env.STEPMARK_LOCAL_SITE_ROOT?
  resolve(process.env.STEPMARK_LOCAL_SITE_ROOT):fileURLToPath(new URL("../../",import.meta.url));
const web=join(root,"apps","web");
const origin="http://127.0.0.1:8080";

async function verifiedIsolatedDatabase() {
  const scratch=process.env.STEPMARK_ISOLATED_SCRATCH_ROOT;
  assert.ok(scratch&&isAbsolute(scratch)&&basename(scratch).startsWith("stepmark-v32-pg-"),
    "run the smoke via with-isolated-postgres.mjs");
  const connectionString=process.env.DATABASE_URL;
  assert.equal(process.env.DIRECT_URL,connectionString);
  const url=new URL(connectionString);
  assert.ok(url.protocol==="postgresql:"&&url.hostname==="127.0.0.1"&&url.port&&url.pathname==="/postgres",
    "smoke database must be an isolated loopback PostgreSQL instance");
  const db=new pg.Pool({connectionString,max:1,connectionTimeoutMillis:3000});
  try {
    const {rows:[identity]}=await db.query("SELECT host(inet_server_addr()) AS host, inet_server_port() AS port, current_database() AS database, current_setting('data_directory') AS directory");
    assert.ok(identity.host==="127.0.0.1"&&identity.port===Number(url.port)&&identity.database==="postgres"&&
      realpathSync(identity.directory)===realpathSync(join(scratch,"data")), "PostgreSQL is outside the isolated directory");
    return db;
  } catch (error) {
    await db.end();
    throw error;
  }
}

function child(args,environment,options={}){
  const processHandle=spawn(process.execPath,args,{cwd:root,env:environment,
    stdio:["pipe","pipe","pipe"],...options});
  processHandle.stdin.on("error",()=>{});
  let output="";
  for(const stream of [processHandle.stdout,processHandle.stderr]){
    stream.setEncoding("utf8");
    stream.on("data",chunk=>{output=(output+chunk).slice(-16384);});
  }
  const done=new Promise((resolve,reject)=>{
    processHandle.once("error",reject);
    processHandle.once("close",code=>resolve({code,output}));
  });
  return {processHandle,done,output:()=>output};
}

async function seedIntervention(db,email){
  const {rows:[account]}=await db.query('SELECT "userId" FROM "Credential" WHERE email=$1',[email]);
  assert.ok(account?.userId);
  const userId=account.userId,habitId=randomUUID(),goalId=randomUUID();
  const controlId=randomUUID(),obstacleId=randomUUID();
  const digest=id=>createHash("sha256").update(id).digest("hex");
  const reportDay=new Date().toISOString().slice(0,10);
  await db.query("BEGIN");
  try{
    await db.query('INSERT INTO "Habit" ("id","userId","title","action") VALUES ($1::uuid,$2::uuid,$3,$4)',[
      habitId,userId,"B09 HTTP 阅读干预","拆分下一次阅读任务"
    ]);
    const {rows:[goal]}=await db.query(
      'INSERT INTO "Goal" ("id","userId","title","goalType","status","progressMode","quantityTotal","quantityUnit","updatedAt") VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,CURRENT_TIMESTAMP) RETURNING "revision"',
      [goalId,userId,"降低阅读启动负担","habit","ACTIVE","quantity",1,"session"]
    );
    await db.query('INSERT INTO "GoalLink" ("id","goalId","targetType","targetId","role") VALUES ($1::uuid,$2::uuid,$3,$4,$5)',[
      randomUUID(),goalId,"habit",habitId,"supports"
    ]);
    const evidence=async(id,quote,rubric,context)=>db.query(
      'INSERT INTO "WorkEvidence" ("id","userId","domain","stage","actionQuote","outcomeQuote","digest","reportDay","modelId","rubric","observedOn","assistanceLevel","independentContribution","reviewStatus","timePrecision","context") VALUES ($1::uuid,$2::uuid,$3,1,$4,NULL,$5,$6,$7,$8,CURRENT_DATE,$9,false,$10,$11,$12::jsonb)',
      [id,userId,"habit_intervention",quote,digest(id),reportDay,"intervention-rule-v1",rubric,"unknown","user_confirmed","exact",JSON.stringify(context)]
    );
    await evidence(controlId,"synthetic-http-control","control-v1",{
      format:"intervention-rule-control-v1",requestId:randomUUID(),habitId,goalId,phase:"active",
      strategyWhitelist:["task_decomposition","rest"],burdenPreference:"medium",maxBurden:40,
      sensitiveConsent:false,refusedCandidateIds:[],dataOrigin:"synthetic"
    });
    await evidence(obstacleId,"synthetic-http-obstacle","obstacle-v1",{
      format:"intervention-rule-obstacle-v1",habitId,goalId,kind:"task_size",severity:0.8,dataOrigin:"synthetic"
    });
    await db.query(
      'INSERT INTO "HabitComBHypothesis" ("id","userId","habitId","dimension","state","source","evidenceRef") VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7)',
      [randomUUID(),userId,habitId,"capability","hinders","self_report",obstacleId]
    );
    await db.query("COMMIT");
    return {userId,habitId,goalId,goalRevision:goal.revision};
  }catch(error){
    await db.query("ROLLBACK");
    throw error;
  }
}

async function waitUntilHealthy(site){
  for(let tries=0;tries<120&&site.processHandle.exitCode===null;tries++){
    try{
      const response=await fetch(origin+"/api/health",{signal:AbortSignal.timeout(500)});
      if(response.ok&&(await response.json()).service==="stepmark-web")return;
    }catch{}
    await delay(200);
  }
  if(site.processHandle.exitCode!==null)assert.fail((await site.done).output);
  assert.fail("local production server did not start");
}

function smokeDiagnostics(site, phase, error) {
  const listener = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess"
  ], {encoding:"utf8", timeout:4000, windowsHide:true});
  // Emit only known lifecycle records and error codes. Request and service output can contain session material.
  const lifecycle = site?.output().split(/\r?\n/u).filter((line) =>
    /^STEPMARK_WORKER (?:running|exited|restarted) \d+$|^配置与数据库检查通过。$|^StepMark 正在监听 http:\/\/127\.0\.0\.1:8080 · 本机模式$/u.test(line)
  ).slice(-8);
  const code = error?.cause?.code ?? error?.code;
  return {
    phase, node:process.version, osRelease:release(), launcherPid:site?.processHandle.pid,
    launcherExit:site?.processHandle.exitCode, launcherSignal:site?.processHandle.signalCode,
    listenerPids:(listener.stdout ?? "").split(/\s+/u).filter((pid) => /^\d+$/u.test(pid)).map(Number),
    listenerCheck:listener.error?.code ?? listener.status, lifecycle,
    code:typeof code === "string" && /^[A-Z0-9_]{1,50}$/u.test(code) ? code : undefined
  };
}

async function connectionCounts(db) {
  const {rows}=await db.query(
    "SELECT application_name, count(*)::int AS count FROM pg_stat_activity WHERE application_name = ANY($1::text[]) GROUP BY application_name",
    [["stepmark-web-pool","stepmark-model-fit-pool","stepmark-model-fit-worker"]]
  );
  return Object.fromEntries(rows.map(({application_name,count})=>[application_name,count]));
}

function assertServiceGeneration(site,sample) {
  const workers=Array.from(site.output().matchAll(/^STEPMARK_WORKER running (\d+)$/gmu));
  assert.equal(workers.length,1,"one Worker was launched for this service generation");
  const pid=Number(workers[0][1]);
  assert.ok(sample.processes.some(row=>row.pid===site.processHandle.pid&&row.name==="node.exe"));
  assert.ok(sample.processes.some(row=>row.pid===pid&&row.name==="node.exe"));
  assert.ok(sample.processes.some(row=>row.name==="StepMark-Native-Resource-Host.exe"));
}

async function stopSite(site,state,samples,label,db){
  const runningConnections=await connectionCounts(db);
  assert.ok((runningConnections["stepmark-web-pool"]??0)>0);
  assert.equal(runningConnections["stepmark-model-fit-worker"],1);
  site.processHandle.stdin.end("stop\n");
  const stopped=await site.done;
  assert.equal(stopped.code,0,stopped.output);
  await assertReaped(state);
  const sample=resourceSample(label,state);
  const stoppedConnections=await connectionCounts(db);
  assert.deepEqual(stoppedConnections,{});
  const diagnostics=stopped.output.split(/\r?\n/u)
    .filter(line=>line.startsWith("STEPMARK_WEB_RESOURCES "))
    .map(line=>JSON.parse(line.slice("STEPMARK_WEB_RESOURCES ".length)));
  assert.ok(diagnostics.some(row=>row.event==="stopped"&&row.heapUsed>0&&row.arrayBuffers>=0));
  const workerDiagnostics=stopped.output.split(/\r?\n/u)
    .filter(line=>line.startsWith("[worker] {"))
    .flatMap(line=>{
      const summary=JSON.parse(line.slice("[worker] ".length));
      return summary.resources ? [summary.resources] : [];
    });
  assert.ok(workerDiagnostics.some(row=>row.heapUsed>0&&row.rss>0));
  samples.push({...sample,runningConnections,stoppedConnections,diagnostics,workerDiagnostics});
  assert.equal(sample.processCount,0);
}

test("local production startup, login, AI research, feedback, revocation and desktop PKCE stay on loopback",{timeout:90000},async(t)=>{
  const email="local_smoke_"+randomBytes(6).toString("hex")+"@example.test";
  const password=randomBytes(24).toString("base64url");
  const providerFixture=pathToFileURL(fileURLToPath(new URL("test-fixtures/controlled-assistant-fetch.mjs",import.meta.url))).href;
  const env={...process.env,NODE_ENV:"production",RATE_LIMIT_SECRET:randomBytes(32).toString("base64url"),
    NEXT_TELEMETRY_DISABLED:"1",RESEND_API_KEY:"",AUTH_FROM_EMAIL:"",WECHAT_APP_ID:"",WECHAT_APP_SECRET:"",
    AI_ASSISTANT_PROVIDER:"openai",AI_ASSISTANT_API_KEY:"controlled-local-http-test",AI_ASSISTANT_MODEL:"controlled-local-http-v1",
    WORKER_ENABLED:"true",STEPMARK_USE_SYSTEM_PROXY:"0",STEPMARK_RESOURCE_DIAGNOSTICS:"1",
    NODE_OPTIONS:[process.env.NODE_OPTIONS,`--import=${providerFixture}`].filter(Boolean).join(" ")};
  const db=await verifiedIsolatedDatabase();
  if(process.env.STEPMARK_LOCAL_SITE_ROOT){
    mkdirSync(join(root,"config"),{recursive:true});
    writeFileSync(join(root,"config",".env"),
      `DATABASE_URL=${process.env.DATABASE_URL}\nRATE_LIMIT_SECRET=${env.RATE_LIMIT_SECRET}\n`,{mode:0o600});
    delete env.DATABASE_URL;
    delete env.RATE_LIMIT_SECRET;
  }
  const account=child(["../../node_modules/tsx/dist/cli.mjs","--tsconfig","tsconfig.json",
    "scripts/create-local-account.ts",email],env,{cwd:web});
  account.processHandle.stdin.end(password+"\n");
  const samples=[resourceSample("before",null)];
  let site;
  let phase="create account";
  const stopOnAbort=()=>{
    if(site&&!site.processHandle.stdin.writableEnded)site.processHandle.stdin.end("stop\n");
  };
  t.signal.addEventListener("abort",stopOnAbort,{once:true});
  try{
    const created=await account.done;
    assert.equal(created.code,0,created.output);
    const study=await seedIntervention(db,email);
    site=child(["deploy/windows/start-site.mjs"],env);
    phase="start local Web and Worker";
    await waitUntilHealthy(site);
    const firstState=ownedTreeState(site.processHandle.pid);
    samples.push(resourceSample("running-1",firstState));
    assertServiceGeneration(site,samples.at(-1));

    phase="GET login page";
    const homepage=await fetch(origin+"/login");
    assert.equal(homepage.status,200);
    assert.ok(homepage.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
    assert.doesNotMatch(homepage.headers.get("content-security-policy")??"",/upgrade-insecure-requests/);
    phase="GET forwarded-host rejection";
    assert.equal((await fetch(origin+"/api/health",{headers:{"x-forwarded-host":"stepmark.xin"}})).status,421);
    const body=JSON.stringify({email,password});
    const login=(requestOrigin)=>fetch(origin+"/api/v1/auth/login",{method:"POST",
      body,headers:{origin:requestOrigin,"Content-Type":"application/json"}});
    phase="POST cross-origin login rejection";
    assert.equal((await login("https://stepmark.xin")).status,403);
    phase="POST local login";
    const authenticated=await login(origin);
    assert.equal(authenticated.status,200);
    const setCookie=authenticated.headers.get("set-cookie")??"";
    assert.match(setCookie,/HttpOnly/i);
    assert.doesNotMatch(setCookie,/; ?secure(?:;|$)/i);
    const cookie=setCookie.split(";")[0];
    const consentRead=origin+"/api/v1/quant/model-ai-consent";
    phase="GET cross-origin consent rejection";
    assert.equal((await fetch(consentRead,{headers:{cookie,"sec-fetch-site":"cross-site"}})).status,403);
    phase="GET authenticated dashboard";
    const dashboard=await fetch(origin+"/dashboard",{headers:{cookie},redirect:"manual"});
    assert.equal(dashboard.status,200);
    const dashboardHtml=await dashboard.text();
    assert.ok(/<a\b[^>]*\bhref="\/practice"[^>]*>.*?独立练习.*?<\/a>/u.test(dashboardHtml),"new accounts must have a direct practice link");
    assert.ok(!/可选练习、初测与复测|逻辑推理训练与复测/.test(dashboardHtml),"new accounts must not enter the old assessment flow from the dashboard");
    phase="GET independent practice";
    const practice=await fetch(origin+"/practice",{headers:{cookie},redirect:"manual"});
    assert.equal(practice.status,200);
    assert.ok((await practice.text()).includes("<h1>推理专项训练</h1>"),"independent practice must render without assessment history");
    phase="GET ability coaching snapshot";
    const coaching=await fetch(origin+"/api/v1/ability-coaching",{headers:{cookie}});
    assert.equal(coaching.status,200);
    assert.equal((await coaching.json()).canCoach,false);
    phase="desktop authorization";
    const verifier=randomBytes(32).toString("base64url");
    const state=randomBytes(32).toString("base64url");
    const redirectUri="http://127.0.0.1:42991/callback";
    const authUrl=new URL("/api/v1/auth/desktop/authorize",origin);
    authUrl.search=new URLSearchParams({code_challenge:createHash("sha256").update(verifier).digest("base64url"),
      state,redirect_uri:redirectUri}).toString();
    const anonymous=await fetch(authUrl,{redirect:"manual"});
    assert.equal(anonymous.status,302);
    assert.equal(new URL(anonymous.headers.get("location")).origin,origin);
    const consent=await fetch(authUrl,{method:"POST",headers:{cookie,origin},redirect:"manual"});
    assert.equal(consent.status,303);
    const callback=new URL(consent.headers.get("location"));
    assert.equal(callback.origin+callback.pathname,redirectUri);
    assert.equal(callback.searchParams.get("state"),state);
    const exchange=await fetch(origin+"/api/v1/auth/desktop/exchange",{method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify({
        code:callback.searchParams.get("code"),codeVerifier:verifier,redirectUri
      })});
    assert.equal(exchange.status,200);
    const {accessToken}=await exchange.json();
    const me=await fetch(origin+"/api/v1/me",{headers:{authorization:"Bearer "+accessToken}});
    assert.equal(me.status,200);
    assert.equal((await me.json()).user.email,email);
    const desktopAssistant=(token)=>fetch(origin+"/api/v1/assistant",{headers:{authorization:"Bearer "+token}});
    assert.equal((await desktopAssistant(accessToken)).status,403);
    authUrl.searchParams.set("scope","workspace-v1");
    const workspaceConsent=await fetch(authUrl,{method:"POST",headers:{cookie,origin},redirect:"manual",
      body:new URLSearchParams({approveScope:"workspace-v1"})});
    assert.equal(workspaceConsent.status,303);
    const workspaceCallback=new URL(workspaceConsent.headers.get("location"));
    assert.equal(workspaceCallback.origin+workspaceCallback.pathname,redirectUri);
    assert.equal(workspaceCallback.searchParams.get("state"),state);
    const workspaceExchange=await fetch(origin+"/api/v1/auth/desktop/exchange",{method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify({
        code:workspaceCallback.searchParams.get("code"),codeVerifier:verifier,redirectUri
      })});
    assert.equal(workspaceExchange.status,200);
    const {accessToken:workspaceToken}=await workspaceExchange.json();
    assert.match(workspaceToken,/^sm_desktop_v2\./);
    const workbench=await desktopAssistant(workspaceToken);
    assert.equal(workbench.status,200);
    assert.equal((await workbench.json()).userId,study.userId);
    phase="desktop practice proposal";
    const desktopPractice=async(body)=>await fetch(origin+"/api/v1/assistant",{method:"POST",
      headers:{authorization:"Bearer "+workspaceToken,"Content-Type":"application/json"},body:JSON.stringify(body),
      signal:AbortSignal.any([t.signal,AbortSignal.timeout(12_000)])});
    const syntheticPractice=await desktopPractice({
      message:"我想提高泵站故障排查的推理质量",requestId:randomUUID(),localDate:new Date().toISOString().slice(0,10),
      consentToAI:true,consentUserId:study.userId,practiceScope:"conversation-v1",personalGrowthContext:"summary-v1"
    });
    assert.equal(syntheticPractice.status,200);
    const {practiceProposal}=await syntheticPractice.json();
    assert.equal(practiceProposal.action.op,"suggest");
    phase="desktop practice confirmation";
    const acceptPractice={confirmPractice:true,consentToAI:true,consentUserId:study.userId,requestId:practiceProposal.id,proof:practiceProposal.proof};
    const practiceResponse=await desktopPractice(acceptPractice);
    assert.equal(practiceResponse.status,200);
    const {practice:acceptedPractice}=await practiceResponse.json();
    assert.equal(acceptedPractice.status,"accepted");
    phase="desktop practice receipt recovery";
    const practiceReceipt=await fetch(origin+`/api/v1/assistant?requestId=${practiceProposal.id}`,{headers:{authorization:"Bearer "+workspaceToken}});
    assert.equal(practiceReceipt.status,200);
    assert.equal((await practiceReceipt.json()).receipt.practice.id,acceptedPractice.id);
    const desktopLogout=await fetch(origin+"/api/v1/auth/desktop/logout",{method:"POST",
      headers:{authorization:"Bearer "+workspaceToken}});
    assert.equal(desktopLogout.status,200);
    assert.equal((await desktopAssistant(workspaceToken)).status,401);
    assert.equal((await desktopPractice(acceptPractice)).status,401);
    console.log("STEPMARK_LOCAL_DESKTOP_WORKSPACE "+JSON.stringify({legacyDenied:true,explicitApproval:true,practiceReceipt:true,revoked:true}));

    phase="ordinary assistant";
    const api=async(path,method="GET",body)=>{
      const response=await fetch(origin+path,{method,headers:{cookie,origin,
        ...(body===undefined?{}:{"Content-Type":"application/json"})},
        ...(body===undefined?{}:{body:JSON.stringify(body)})});
      return {status:response.status,body:await response.json()};
    };
    const ordinary=await api("/api/v1/assistant","POST",{
      message:"先普通讨论，不启动后台研究",requestId:randomUUID(),localDate:new Date().toISOString().slice(0,10),
      consentToAI:true,includeGoalContext:true,selectedGoalId:study.goalId,history:[]
    });
    assert.equal(ordinary.status,200,JSON.stringify(ordinary.body));
    assert.equal(typeof ordinary.body.reply,"string");
    assert.equal(ordinary.body.decision?.outcomes?.some(row=>row.status==="queued")??false,false);
    assert.equal(await db.query('SELECT COUNT(*)::int AS count FROM "ModelFitJob" WHERE "userId"=$1 AND "jobType"=$2',[study.userId,"intervention_rule"])
      .then(result=>result.rows[0].count),0);

    const message="请在降低阅读启动负担目标内复核非因果干预建议";
    phase="Edge research and feedback";
    let requestId=await verifyWebAssistantInEdge({origin,cookie,message,...study});
    if(requestId){
      console.log("STEPMARK_LOCAL_BROWSER "+JSON.stringify({browser:"Edge",renderedJobResult:true,receiptAfterReload:true,
        interimDictationFixture:true,mobileHorizontalOverflow:false}));
    }else{
      const granted=await api("/api/v1/quant/model-ai-consent","PUT",{granted:true});
      assert.equal(granted.status,200,JSON.stringify(granted.body));
      assert.equal(granted.body.granted,true);
      requestId=randomUUID();
      const accepted=await api("/api/v1/assistant","POST",{
        message,requestId,
        localDate:new Date().toISOString().slice(0,10),consentToAI:true,consentToResearch:true,
        includeGoalContext:true,selectedGoalId:study.goalId,history:[]
      });
      assert.equal(accepted.status,200,JSON.stringify(accepted.body));
    }
    let receipt;
    for(let tries=0;tries<80;tries++){
      receipt=await api(`/api/v1/assistant?requestId=${requestId}`);
      assert.equal(receipt.status,200);
      if(receipt.body.decision.outcomes[0]?.jobStatus==="DONE")break;
      await delay(250);
    }
    assert.equal(receipt.body.decision.source,"api_llm");
    assert.notEqual(receipt.body.decision.decisionId,requestId);
    const completed=receipt.body.decision.outcomes.find(row=>row.capabilityRef?.includes("intervention-rule-v1"));
    assert.ok(completed?.jobId&&completed.jobRevision,JSON.stringify(receipt.body.decision));
    assert.equal(completed.status,"queued");
    assert.equal(completed.jobStatus,"DONE",JSON.stringify(completed));
    assert.equal(completed.resultSummary.decision.selectedCandidateId,"task_decomposition");
    assert.equal(completed.resultSummary.causalClaim,false);
    const serialized=JSON.stringify(completed);
    for(const privateValue of ["synthetic-http-control","synthetic-http-obstacle","inputPayload","requestText","responseText"]){
      assert.equal(serialized.includes(privateValue),false);
    }

    await delay(5);
    const feedback=await api(`/api/v1/quant/habits/${study.habitId}/intervention`,"PUT",{
      operation:"feedback",consentToResearch:true,requestId:randomUUID(),decisionJobId:completed.jobId,
      expectedDecisionRevision:completed.jobRevision,kind:"progress",value:0.5,
      quote:"synthetic independent owner progress"
    });
    assert.equal(feedback.status,200,JSON.stringify(feedback.body));
    assert.ok(feedback.body.feedbackId);
    assert.equal(feedback.body.causalClaim,false);
    assert.equal(feedback.body.adoptionAllowed,false);

    const revoked=await api("/api/v1/quant/model-ai-consent","PUT",{granted:false});
    assert.equal(revoked.status,200,JSON.stringify(revoked.body));
    assert.equal(revoked.body.granted,false);
    const unavailable=await api(`/api/v1/assistant?requestId=${requestId}`);
    assert.equal(unavailable.body.decision.outcomes[0].resultSummary.status,"UNAVAILABLE");
    assert.equal(unavailable.body.decision.outcomes[0].resultSummary.decision,undefined);
    assert.equal((await db.query('SELECT "revision" FROM "Goal" WHERE id=$1::uuid',[study.goalId])).rows[0].revision,study.goalRevision);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM "HabitEvent" WHERE "habitId"=$1::uuid',[study.habitId])).rows[0].count,0);
    console.log("STEPMARK_LOCAL_ASSISTANT "+JSON.stringify({ordinary:"OK",decision:"DONE",feedback:"RECORDED",revoked:"UNAVAILABLE"}));

    phase="restart and verify resource reaping";
    await stopSite(site,firstState,samples,"stopped-1",db);

    site=child(["deploy/windows/start-site.mjs"],env);
    await waitUntilHealthy(site);
    const secondState=ownedTreeState(site.processHandle.pid);
    samples.push(resourceSample("running-2",secondState));
    assertServiceGeneration(site,samples.at(-1));
    assert.equal((await login(origin)).status,200);
    const persisted=await api(`/api/v1/assistant?requestId=${requestId}`);
    assert.equal(persisted.status,200);
    assert.equal(persisted.body.decision.outcomes[0].resultSummary.status,"UNAVAILABLE");
    await stopSite(site,secondState,samples,"stopped-2",db);
    console.log("STEPMARK_LOCAL_RESTART "+JSON.stringify({session:"OK",revocationPersisted:true}));
    console.log("STEPMARK_LOCAL_RESOURCE_SAMPLE "+JSON.stringify(samples));
  }catch(error){
    console.error("STEPMARK_LOCAL_FAILED_PHASE "+JSON.stringify({...smokeDiagnostics(site, phase, error),
      controlledProvider:Boolean(site?.output().includes("STEPMARK_CONTROLLED_PROVIDER_FETCH")),
      controlledPracticeProvider:Boolean(site?.output().includes("STEPMARK_CONTROLLED_PROVIDER_PRACTICE"))}));
    if(phase==="desktop practice proposal"){
      const {rows}=await db.query(`SELECT state, wait_event_type, wait_event,
        CASE WHEN query LIKE '%pg_advisory_xact_lock%' THEN 'admission_lock'
             WHEN query LIKE '%"RateLimitBucket"%' THEN 'rate_bucket'
             WHEN query LIKE '%"AssistantAction"%' THEN 'assistant_receipt'
             WHEN query LIKE '%"GrowthPractice"%' THEN 'practice'
             WHEN query LIKE '%"Session"%' THEN 'session'
             WHEN query LIKE 'COMMIT' OR query LIKE 'ROLLBACK' THEN query ELSE 'other' END AS category
        FROM pg_stat_activity WHERE application_name='stepmark-web-pool'`);
      console.error("STEPMARK_LOCAL_DB_PHASE "+JSON.stringify(rows));
    }
    throw error;
  }finally{
    t.signal.removeEventListener("abort",stopOnAbort);
    if(site?.processHandle.exitCode===null){
      stopOnAbort();
      const stopped=await Promise.race([site.done.then(()=>true),delay(6000,false,{ref:false})]);
      if(!stopped&&site.processHandle.exitCode===null)site.processHandle.kill();
      await site.done;
    }
    await db.query('DELETE FROM "User" WHERE id IN (SELECT "userId" FROM "Credential" WHERE email=$1)',[email]);
    await db.end();
  }
});
