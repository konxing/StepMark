import {test} from "node:test";
import assert from "node:assert/strict";
import {customAiNetworkMode,providerAiNetworkMode,publicAiAddress,proxyEnvironment,safeAiErrorCode,windowsHttpsProxy} from "../src/server/ai-network";
import {aiErrorMessage} from "../src/lib/ai-errors";

test("Windows shared and per-protocol proxies select the HTTPS server",()=>{
  assert.equal(windowsHttpsProxy("127.0.0.1:7897"),"http://127.0.0.1:7897/");
  assert.equal(windowsHttpsProxy("http=127.0.0.1:80;https=127.0.0.1:7897"),"http://127.0.0.1:7897/");
  assert.equal(windowsHttpsProxy("http=127.0.0.1:80"),undefined);
  assert.equal(windowsHttpsProxy("https://proxy.example.com:8443"),"https://proxy.example.com:8443/");
  for(const raw of ["socks5://127.0.0.1:7897","http://proxy.example.com/a","http://proxy.example.com/?key=x"]){
    assert.throws(()=>windowsHttpsProxy(raw),/AI_PROXY_INVALID/);
  }
});

test("explicit proxy wins, opt-out works and loopback bypasses the proxy",()=>{
  const config=proxyEnvironment({HTTPS_PROXY:"http://explicit.example.com:8123",NO_PROXY:".internal"},"127.0.0.1:7897");
  assert.equal(config.mode,"environment_proxy");
  assert.equal(config.proxy?.HTTPS_PROXY,"http://explicit.example.com:8123/");
  assert.equal(config.proxy?.NO_PROXY,".internal,localhost,127.0.0.1,::1");
  assert.equal(proxyEnvironment({https_proxy:"http://lower.example.com",HTTPS_PROXY:"http://upper.example.com"}).proxy?.HTTPS_PROXY,
    "http://lower.example.com/");
  assert.deepEqual(proxyEnvironment({STEPMARK_USE_SYSTEM_PROXY:"0"},"127.0.0.1:7897"),{mode:"direct"});
  assert.deepEqual(proxyEnvironment({HTTPS_PROXY:""},"127.0.0.1:7897"),{mode:"direct"});
  assert.deepEqual(proxyEnvironment({}),{mode:"direct"});
});

test("network diagnostics expose fixed categories and discard private details",()=>{
  for(const [code,expected] of [
    ["ENOTFOUND","AI_DNS_FAILED"],["EAI_AGAIN","AI_DNS_FAILED"],
    ["EACCES","AI_NETWORK_BLOCKED"],["ECONNREFUSED","AI_CONNECTION_REFUSED"],
    ["CERT_HAS_EXPIRED","AI_TLS_FAILED"],["UND_ERR_HEADERS_TIMEOUT","AI_TIMEOUT"]
  ]){
    const error=new Error("private host and secret",{cause:Object.assign(new Error("private cause"),{code})});
    assert.equal(safeAiErrorCode(error),expected);
    assert.ok(aiErrorMessage(safeAiErrorCode(error)));
    assert.ok(!aiErrorMessage(safeAiErrorCode(error))?.includes("private"));
  }
  assert.equal(safeAiErrorCode(new DOMException("private detail","TimeoutError")),"AI_TIMEOUT");
  assert.equal(safeAiErrorCode(new Error("AI_INSUFFICIENT_BALANCE")),"AI_INSUFFICIENT_BALANCE");
  assert.equal(safeAiErrorCode(new Error("unknown private error")),undefined);
  assert.equal(aiErrorMessage("__proto__"),undefined);
});

test("the reported route respects the HTTPS provider's proxy bypass rules",()=>{
  const host="maas.qianwenaiapi.com";
  assert.equal(proxyEnvironment({HTTPS_PROXY:"http://proxy.example.com",NO_PROXY:"*"}).proxy?.NO_PROXY,"*");
  for(const NO_PROXY of ["*",host+":443",".qianwenaiapi.com","*.qianwenaiapi.com"]){
    assert.equal(providerAiNetworkMode(host,"windows_proxy",{NO_PROXY}),"direct");
  }
  assert.equal(providerAiNetworkMode(host,"environment_proxy",{NO_PROXY:host+":80"}),"environment_proxy");
  assert.equal(providerAiNetworkMode(host,"windows_proxy",{NO_PROXY:"other."+host}),"windows_proxy");
});

test("custom AI dials only globally routed DNS answers",()=>{
  for(const address of ["127.0.0.1","10.0.0.1","100.100.100.200","169.254.169.254",
    "192.0.2.1","224.0.0.1","255.255.255.255","::1","::ffff:127.0.0.1","fc00::1",
    "fe80::1","2001:db8::1","2002:c000:0201::","not-an-address"]){
    assert.equal(publicAiAddress(address),false,address);
  }
  assert.equal(publicAiAddress("8.8.8.8"),true);
  assert.equal(publicAiAddress("2606:4700:4700::1111"),true);
  assert.equal(customAiNetworkMode("llm.example.com","direct",{}),"direct");
  assert.equal(customAiNetworkMode("llm.example.com","windows_proxy",{NO_PROXY:"llm.example.com:443"}),"direct");
  for(const NO_PROXY of [undefined,"example.com","other.llm.example.com","*"]){
    assert.throws(()=>customAiNetworkMode("llm.example.com","environment_proxy",{NO_PROXY}),/AI_CUSTOM_PROXY_UNSUPPORTED/);
  }
});
