import { ApiError, appOrigin } from "./security";

export function emailAvailable(): boolean {
  return Boolean(process.env.RESEND_API_KEY && process.env.AUTH_FROM_EMAIL);
}
/** Send recovery mail through the configured sender and a fixed upstream host. */
export async function sendPasswordReset(email:string,token:string):Promise<void>{
  if(!emailAvailable())throw new ApiError(503,"EMAIL_NOT_CONFIGURED");
  const link=`${appOrigin()}/reset-password?token=${encodeURIComponent(token)}`;
  const response=await fetch("https://api.resend.com/emails",{
    method:"POST",headers:{"Authorization":`Bearer ${process.env.RESEND_API_KEY!}`,"Content-Type":"application/json"},
    body:JSON.stringify({from:process.env.AUTH_FROM_EMAIL,to:[email],subject:"重置 StepMark 密码",
      text:`有人请求重置 StepMark 账户密码。链接 30 分钟内有效：\n${link}\n如果不是你发起的，请忽略。`}),
    signal:AbortSignal.timeout(6000),cache:"no-store"
  });
  if(!response.ok)throw new ApiError(503,"EMAIL_DELIVERY_FAILED");
}
