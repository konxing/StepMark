/**
 * WeChat-specific transport adapter. Page components must not implement their
 * own authentication headers, provider URLs or error parsing.
 * No backend credentials or AI API keys belong in the mini-program bundle.
 */
const { createAssistantStream, createUtf8Decoder } = require("./assistant-stream");
function requestApi({apiBase,path,method="GET",data,accessToken,authenticated=true,onTask,onEvent}){
  if(typeof apiBase!=="string"||
     !/^https:\/\/[a-z0-9.-]+(?::443)?$/i.test(apiBase)||
     apiBase.includes("..")||apiBase.includes("--")){
    return Promise.reject(new Error("请先配置已注册的 HTTPS API 域名"));
  }
  if(typeof path!=="string"||!path.startsWith("/api/v1/")||
     path.startsWith("//")||path.includes("#")||path.includes("\\")||
     /(?:^|\/)\.\.?\//.test(path)||/%2e|%2f|%5c/i.test(path)||
     !/^(GET|POST|PUT|DELETE)$/.test(method)){
    return Promise.reject(new Error("不支持的 API 请求"));
  }
  if(authenticated&&(!accessToken||typeof accessToken!=="string")){
    return Promise.reject(new Error("登录信息已过期"));
  }
  return new Promise((resolve,reject)=>{
    const stream = typeof onEvent === "function" && path === "/api/v1/assistant" && method === "POST"
      ? createAssistantStream(onEvent) : null;
    let chunked = false;
    const task=wx.request({
      url:apiBase+path,method,
      header:Object.assign({"content-type":"application/json"},
        authenticated?{"Authorization":"Bearer "+accessToken}:{}),
      data,timeout:path==="/api/v1/assistant"&&method==="POST"?120000:8000,
      ...(stream ? { enableChunked: true, responseType: "arraybuffer" } : {}),
      success:res=>{
        if(res.statusCode>=200&&res.statusCode<300){
          if (stream) {
            try {
              if (res.data && typeof res.data.reply === "string") { resolve(res.data); return; }
              if (!chunked && res.data) stream.push(res.data);
              resolve(stream.finish());
            } catch (error) { reject(error); }
          } else resolve(res.data);
          return;
        }
        let body = res.data;
        if (stream && body && typeof body === "object" && body.byteLength !== undefined) {
          try { body = JSON.parse(createUtf8Decoder().decode(body)); } catch { body = null; }
        }
        const code=body&&body.error&&body.error.code;
        // WeChat response headers may differ in casing; do not trust arbitrary text.
        const headers=res.header||{};
        const key=Object.keys(headers).find(name=>name.toLowerCase()==="retry-after");
        const raw=key?String(headers[key]):"";
        const seconds=/^[0-9]{1,5}$/.test(raw)?Number(raw):0;
        const backoff=seconds>=1&&seconds<=86400?"请在约 "+Math.ceil(seconds/60)+" 分钟后重试。":"请稍后再试。";
        const error=new Error(res.statusCode===401?"登录信息已过期":
          code==="REGISTRATION_CLOSED"?"此微信账号尚未开通，请联系管理员。":
          code==="ASSISTANT_NOT_CONFIGURED"?"服务器暂未配置对话 AI，可先使用手动管理。":
          code==="RATE_LIMITED"?"操作过于频繁，"+backoff:
          "服务请求失败（"+res.statusCode+"）");
        error.code=code;reject(error);
      },
      fail:()=>reject(new Error("网络请求失败"))
    });
    if (stream && typeof task?.onChunkReceived === "function") task.onChunkReceived(({data}) => {
      chunked = true;
      try { stream.push(data); } catch (error) { task.abort(); reject(error); }
    });
    if(typeof onTask==="function")onTask(task);
  });
}
module.exports={requestApi};
