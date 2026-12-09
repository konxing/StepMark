import {test} from "node:test";
import assert from "node:assert/strict";
import {createRequire} from "node:module";
const require=createRequire(import.meta.url);
const {timestampLabel,eventOccurrenceLabel,reflectionOccurrenceLabel}=require("../lib/record-time.js");
const {requestApi}=require("../lib/api.js");
const base={apiBase:"https://api.stepmark.example",path:"/api/v1/habits",
  method:"GET",authenticated:true,accessToken:"test-token"};
test("habit record times keep creation seconds separate from logical occurrence dates",()=>{
  const createdAt="2026-12-09T08:12:34Z";
  assert.match(timestampLabel(createdAt),/^记录于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}:34（本地时间）$/u);
  assert.equal(eventOccurrenceLabel({opportunityKey:"session:2026-12-08:morning",occurredAt:createdAt}),"发生于 2026-12-08 上午");
  assert.equal(eventOccurrenceLabel({opportunityKey:"daily:2026-12-08",occurredAt:createdAt}),"发生于 2026-12-08");
  assert.equal(eventOccurrenceLabel({opportunityKey:"session:2026-12-08:morning:二"}),"发生于 2026-12-08 上午 第二次");
  assert.equal(reflectionOccurrenceLabel({event:{opportunityKey:"session:2026-12-08:evening"},timePrecision:"unknown"}),"发生于 2026-12-08 晚上");
  assert.equal(reflectionOccurrenceLabel({timePrecision:"day",observedLocalDate:"2026-12-08",observedAt:createdAt}),"发生于 2026-12-08");
  assert.equal(reflectionOccurrenceLabel({timePrecision:"day",observedAt:createdAt,createdAt}),"发生时间未明确");
  assert.match(reflectionOccurrenceLabel({timePrecision:"exact",observedAt:createdAt}),/^发生于 .* \d{2}:\d{2}:34（本地时间）$/u);
  assert.equal(reflectionOccurrenceLabel({timePrecision:"unknown",createdAt}),"发生时间未明确");
  assert.match(timestampLabel(createdAt,"更正于"),/^更正于 /u);
});
test("habit record loaders publish timestamp labels without increasing their existing row limits",async()=>{
  const {habitHandlers}=require("../pages/index/habits.js");
  const {reflectionHandlers}=require("../pages/index/reflections.js");
  const createdAt="2026-12-09T08:12:34Z";
  const page={data:{},isCurrentHabitDetail:()=>true,setData(value){Object.assign(this.data,value);},
    api:async path=>path.startsWith("/api/v1/observations")
      ?{events:Array.from({length:30},()=>({createdAt,opportunityKey:"session:2026-12-08:morning"}))}
      :{reflections:Array.from({length:12},()=>({createdAt,timePrecision:"unknown"}))}};
  await habitHandlers.refreshEvents.call(page,{id:"habit"});
  await reflectionHandlers.refreshReflections.call(page,{id:"habit"});
  assert.equal(page.data.recentEvents.length,14);
  assert.equal(page.data.recentReflections.length,5);
  assert.equal(page.data.recentEvents[0].occurredTimeLabel,"发生于 2026-12-08 上午");
  assert.match(page.data.recentEvents[0].recordedTimeLabel,/^记录于 .*:34（本地时间）$/u);
  assert.equal(page.data.recentReflections[0].occurredTimeLabel,"发生时间未明确");
  assert.match(page.data.recentReflections[0].recordedTimeLabel,/^记录于 .*:34（本地时间）$/u);
});
test("WeChat transport sends only StepMark bearer token to configured API",async()=>{
  const original=globalThis.wx;
  const sent=[];
  try{
    globalThis.wx={request(options){sent.push(options);options.success({statusCode:200,
      data:{habits:[]}});}};
    assert.deepEqual(await requestApi(base),{habits:[]});
    assert.equal(sent[0].url,"https://api.stepmark.example/api/v1/habits");
    assert.equal(sent[0].header.Authorization,"Bearer test-token");
    assert.equal(sent[0].timeout,8000);
    await requestApi({...base,path:"/api/v1/auth/wechat",method:"POST",
      authenticated:false,accessToken:null,data:{code:"temporary-code"}});
    assert.equal(sent[1].header.Authorization,undefined);
    await requestApi({...base,path:"/api/v1/assistant",method:"POST"});
    assert.equal(sent[2].timeout,120000);
    await requestApi({...base,path:"/api/v1/assistant",method:"GET"});
    assert.equal(sent[3].timeout,8000);
  }finally{globalThis.wx=original;}
});
test("WeChat transport rejects invalid endpoints and absent sessions before networking",async()=>{
  const original=globalThis.wx;
  let count=0;
  try{
    globalThis.wx={request(){count++;}};
    for(const apiBase of ["","http://api.stepmark.example","https://api.stepmark.example.evil/x",
      "https://user@api.stepmark.example","https://127.0.0.1:8443"]){
      await assert.rejects(requestApi({...base,apiBase}),/HTTPS API 域名/);
    }
    for(const path of ["https://evil.example","//evil.example","/api/v1/../secrets",
      "/api/v1/%2e%2e/secrets"]){
      await assert.rejects(requestApi({...base,path}),/不支持的 API 请求/);
    }
    await assert.rejects(requestApi({...base,accessToken:null}),/登录信息已过期/);
    await assert.rejects(requestApi({...base,method:"PATCH"}),/不支持的 API 请求/);
    assert.equal(count,0);
  }finally{globalThis.wx=original;}
});
test("WeChat transport retains rate-limit, login expiry and network errors",async()=>{
  const original=globalThis.wx;
  try{
    globalThis.wx={request(options){options.success({statusCode:429,
      data:{error:{code:"RATE_LIMITED"}}});}};
    await assert.rejects(requestApi(base),/操作过于频繁，请稍后再试/);
    globalThis.wx={request(options){options.success({statusCode:429,
      header:{"rEtRy-AfTeR":"125"},data:{error:{code:"RATE_LIMITED"}}});}};
    await assert.rejects(requestApi(base),/约 3 分钟后重试/);
    globalThis.wx={request(options){options.success({statusCode:401,
      data:{error:{code:"UNAUTHENTICATED"}}});}};
    await assert.rejects(requestApi(base),/登录信息已过期/);
    globalThis.wx={request(options){options.success({statusCode:403,
      data:{error:{code:"REGISTRATION_CLOSED"}}});}};
    await assert.rejects(requestApi(base),/请联系管理员/);
    globalThis.wx={request(options){options.fail({});}};
    await assert.rejects(requestApi(base),/网络请求失败/);
  }finally{globalThis.wx=original;}
});

test("mini-program public endpoint is the owner-approved canonical origin",()=>{
  const config=require("../config.js");
  assert.deepEqual(config,{apiBase:"https://stepmark.xin"});
});

test("independent reflection dates require the visible today confirmation and never override linked events", async () => {
  const {reflectionHandlers}=require("../pages/index/reflections.js");
  const originalWx=globalThis.wx, originalApp=globalThis.getApp, OriginalDate=globalThis.Date;
  const fixed=OriginalDate.parse("2026-12-08T23:30:00+08:00");
  const scope={token:"synthetic-session",apiBase:"https://fixture.invalid"};
  const sent=[];
  try {
    globalThis.Date=class extends OriginalDate { constructor(value=fixed){super(value);} static now(){return fixed;} };
    globalThis.wx={getStorageSync:key=>key.includes("expires")?fixed+60000:scope.token};
    globalThis.getApp=()=>({globalData:{apiBase:scope.apiBase}});
    const detail={id:"synthetic-habit",scope};
    const page={habitDetail:detail,
      data:{creating:false,feedbackNote:"开始时很自然",feelIndex:3,aiConsent:false,reflectionEventId:"",reflectionObservedToday:false},
      isCurrentHabitDetail:()=>true,setData(value){Object.assign(this.data,value);},
      api:async(_path,_method,body)=>{sent.push(body);return {reflection:{aiStatus:"DISABLED"}};},
      refreshHabitDetails:async()=>{}};
    await reflectionHandlers.saveReflection.call(page);
    assert.equal(sent[0].observedAt,undefined);
    assert.equal(sent[0].observedLocalDate,undefined);
    Object.assign(page.data,{feelIndex:3,feedbackNote:"开始时很自然"});
    reflectionHandlers.setReflectionObservedToday.call(page,{detail:{value:true}});
    await reflectionHandlers.saveReflection.call(page);
    const local=new OriginalDate(fixed);
    assert.equal(sent[1].timePrecision,"day","confirming today does not establish an exact occurrence time");
    assert.equal(sent[1].observedLocalDate,[local.getFullYear(),String(local.getMonth()+1).padStart(2,"0"),String(local.getDate()).padStart(2,"0")].join("-"));
    assert.equal(sent[1].observedAt,new OriginalDate(fixed).toISOString());
    assert.equal(page.data.reflectionObservedToday,false);
    Object.assign(page.data,{feelIndex:3,feedbackNote:"开始时很自然",reflectionObservedToday:true,reflectionEventId:"existing-event"});
    await reflectionHandlers.saveReflection.call(page);
    assert.equal(sent[2].eventId,"existing-event");
    assert.equal(sent[2].observedLocalDate,undefined);
    assert.equal(sent[2].observedAt,undefined);
  } finally {
    globalThis.wx=originalWx;globalThis.getApp=originalApp;globalThis.Date=OriginalDate;
  }
});
